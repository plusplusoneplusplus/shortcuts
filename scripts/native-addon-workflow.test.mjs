import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { chmodSync, cpSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import test from "node:test";
import { tmpdir } from "node:os";
import { basename, join } from "node:path";
import { fileURLToPath } from "node:url";
import { expandedSteps, jobText, loadAction, loadWorkflow } from "./ci/workflow.mjs";
import { builtBinaryPaths, sdksBinaryPath } from "../packages/coc-native/scripts/ensure-native.mjs";

const ci = readFileSync(new URL("../.github/workflows/ci.yml", import.meta.url), "utf8");
const ciWorkflow = loadWorkflow();
const jobOf = (name) => {
    const job = ciWorkflow.jobs[name];
    assert.ok(job, `ci.yml has no job named ${name}`);
    return job;
};
const needsOf = (name) => [].concat(jobOf(name).needs ?? []);
const stepsOf = (name) => expandedSteps(jobOf(name));
/** Index of the first expanded step of `name` whose YAML includes `text`. */
const stepAt = (name, text) => stepsOf(name).findIndex((step) => JSON.stringify(step).includes(JSON.stringify(text).slice(1, -1)));
/** Whether the job downloads the coc-native artifact built for its own matrix OS. */
const downloadsOwnAddon = (name) => stepAt(name, "name: coc-native-${{ matrix.os }}") >= 0
    || stepsOf(name).some((step) => step.with?.name === "coc-native-${{ matrix.os }}");
const gateResults = () => {
    const gate = jobOf("ci");
    const verify = gate.steps.find((step) => step.name === "Verify all required jobs succeeded");
    return { needs: [].concat(gate.needs), run: verify.run, env: verify.env ?? {}, steps: gate.steps };
};

/**
 * A top-level job: for ci.yml the parsed job with local actions expanded (see
 * scripts/ci/workflow.mjs); for other workflows, its text block.
 */
function jobBlock(workflow, name) {
    if (workflow === ci) return jobText(ciWorkflow, name);
    const lines = workflow.split("\n");
    const start = lines.indexOf(`  ${name}:`);
    assert.notEqual(start, -1, `ci.yml has no job named ${name}`);
    let end = lines.length;
    for (let i = start + 1; i < lines.length; i++) {
        if (/^ {2}[\w-]+:$/.test(lines[i])) {
            end = i;
            break;
        }
    }
    return lines.slice(start, end).join("\n");
}

// The addon is mandatory — production server composition requires the native
// Notes capability, and repo listing and file search have no JavaScript lane.
// Every workflow job that boots the server must wait for and download the
// platform addon, and nothing may reintroduce a COC_NATIVE=0 opt-out.
const BOOTS_THE_SERVER = ["coc-test", "coc-test-windows", "e2e", "coc-serve-smoke", "coc-serve-smoke-windows", "docker-build-smoke", "coc-desktop-test", "coc-desktop-test-windows"];

/** The addon job a consumer waits for: its own OS's coc-native leg. */
const addonOf = (name) => name.endsWith("-macos") ? "coc-native-macos"
    : name.endsWith("-windows") || name === "wsl-sandbox-test" ? "coc-native" : "coc-native-linux";

test("coc-native-linux and coc-native-macos are coc-native's other legs: same steps, same env", () => {
    for (const leg of ["coc-native-linux", "coc-native-macos"]) {
        assert.deepEqual(jobOf(leg).steps, jobOf("coc-native").steps, leg);
        assert.deepEqual(jobOf(leg).env, jobOf("coc-native").env, leg);
    }
    assert.equal(jobOf("coc-native-linux").name, "coc-native (${{ matrix.os }})", "stranded.mjs and the run page group the legs by this name");
    // stranded.mjs maps a leg to its job id by name, and the gate reads job ids.
    assert.equal(jobOf("coc-native-macos").name, "coc-native-macos (${{ matrix.os }})");
    assert.deepEqual(jobOf("coc-native-linux").strategy.matrix.os, ["ubuntu-latest"]);
    assert.deepEqual(jobOf("coc-native").strategy.matrix.os, ["windows-latest"]);
    assert.deepEqual(jobOf("coc-native-macos").strategy.matrix.os, ["macos-15"]);
    // Each consumer waits for its own OS's leg alone, so a red Windows addon
    // does not hide the Linux results (or the macOS queue hold up either).
    for (const [name, job] of Object.entries(ciWorkflow.jobs)) {
        // Gates: they wait for results, not for an addon to use.
        if (name === "ci" || name === "macos-go") continue;
        const legs = ["coc-native-linux", "coc-native", "coc-native-macos"].filter((leg) => needsOf(name).includes(leg));
        assert.ok(legs.length <= 1, `${name} must wait for one OS's addon only, not ${legs}`);
        if (legs.length) {
            assert.equal(legs[0], addonOf(name), `${name} must wait for its own OS's addon`);
            assert.ok(job.if.includes(`needs.${legs[0]}.result == 'success'`), `${name} must run only once ${legs[0]} succeeded`);
        }
    }
    assert.ok(!ciWorkflow.jobs["native-ready"], "no job waits for every OS's addon");
});

// The Linux job of each consumer keeps the plain name; its Windows twin waits
// for coc-native (Windows) alone. Same steps, and the gate requires both.
const WINDOWS_TWINS = ["forge-test", "coc-test", "coc-serve-smoke", "coc-desktop-test"];

test("Windows consumers are separate jobs gated on the Windows addon alone, and the gate needs them", () => {
    for (const name of WINDOWS_TWINS) {
        const twin = `${name}-windows`;
        assert.deepEqual(jobOf(twin).steps, jobOf(name).steps, `${twin} must run ${name}'s steps`);
        assert.deepEqual(jobOf(name).strategy.matrix.os, ["ubuntu-latest"], `${name} must leave Windows to ${twin}`);
        assert.deepEqual(jobOf(twin).strategy.matrix.os, ["windows-latest"]);
        const linux = { "coc-native-linux": "coc-native", "coc-server-linux": "coc-server" };
        assert.deepEqual(needsOf(twin), needsOf(name).map((n) => linux[n] ?? n), `${twin} waits for what ${name} waits for, with the Windows addon and coc-server`);
        assert.equal(jobOf(twin).if.replace("needs.coc-native.result", "needs.coc-native-linux.result").replace("needs.coc-server.result", "needs.coc-server-linux.result").replace(" && needs.changes.outputs.coc_test_windows == 'true'", ""), jobOf(name).if);
        assert.equal(jobOf(twin)["timeout-minutes"], jobOf(name)["timeout-minutes"]);
        assert.equal(jobOf(twin).name.split(" (")[0], twin, "stranded.mjs maps a leg to its job id by name");
        assert.ok(gateResults().needs.includes(name) && gateResults().needs.includes(twin), `the ci gate must require ${name} and ${twin}`);
    }
    assert.match(jobOf("coc-test-windows").if, /needs\.changes\.outputs\.coc_test_windows == 'true'/);
    assert.deepEqual(jobOf("coc-test-windows").strategy.matrix.shard, jobOf("coc-test").strategy.matrix.shard);
    assert.deepEqual(needsOf("wsl-sandbox-test"), ["coc-native", "coc-server", "changes"]);
    assert.deepEqual(needsOf("everything-in-rust"), ["coc-native-linux", "coc-server-linux", "build-server", "changes"]);
    assert.deepEqual(needsOf("e2e-without-node"), ["coc-native-linux", "coc-server-linux", "build-server"]);
    assert.deepEqual(jobOf("e2e-without-node").steps, jobOf("e2e").steps);
});

// Each consumer that runs on macOS has a macOS twin that waits only for
// coc-native-macos. Same steps, and the gate requires it, so a macOS failure
// still blocks.
const MACOS_TWINS = ["forge-test", "coc-test", "coc-desktop-test"];

test("macOS consumers are separate jobs gated on the macOS addon alone, and the gate needs them", () => {
    for (const name of MACOS_TWINS) {
        const twin = `${name}-macos`;
        assert.deepEqual(jobOf(twin).steps, jobOf(name).steps, `${twin} must run ${name}'s steps`);
        assert.ok(!jobOf(name).strategy.matrix.os.includes("macos-15"), `${name} must leave macOS to ${twin}`);
        assert.ok(!jobOf(`${name}-windows`).strategy.matrix.os.includes("macos-15"), `${name}-windows must leave macOS to ${twin}`);
        assert.deepEqual(jobOf(twin).strategy.matrix.os, ["macos-15"]);
        assert.ok(needsOf(twin).includes("coc-native-macos") && !needsOf(twin).includes("coc-native-linux"), `${twin} waits only for the macOS addon`);
        assert.ok(needsOf(twin).includes("coc-server-macos") && !needsOf(twin).includes("coc-server-linux"), `${twin} waits only for the macOS coc-server`);
        assert.match(jobOf(twin).if, /needs\.coc-native-macos\.result == 'success' && needs\.coc-server-macos\.result == 'success'/);
        assert.equal(jobOf(twin)["timeout-minutes"], jobOf(name)["timeout-minutes"]);
        assert.equal(jobOf(twin).name.split(" (")[0], twin, "stranded.mjs maps a leg to its job id by name");
        assert.ok(gateResults().needs.includes(twin), `the ci gate must require ${twin}`);
    }
    assert.ok(gateResults().needs.includes("coc-native-macos") && gateResults().needs.includes("coc-server-macos"));
    const own = (os) => (n) => n !== `coc-native-${os}` && n !== `coc-server-${os}`;
    assert.deepEqual(needsOf("coc-test-macos").filter(own("macos")), needsOf("coc-test").filter(own("linux")));
    assert.match(jobOf("coc-test-macos").if, /needs\.changes\.outputs\.coc_test_macos == 'true'/);
    assert.deepEqual(jobOf("coc-test-macos").strategy.matrix.shard, jobOf("coc-test").strategy.matrix.shard);
    assert.equal(jobOf("coc-native-macos").if, "${{ !cancelled() && needs.macos-go.result == 'success' && needs.changes.outputs.docs_only != 'true' && needs.changes.outputs.macos == 'true' }}");
});

test("every job that boots the coc server supplies the addon", () => {
    for (const name of BOOTS_THE_SERVER) {
        // Each job waits for its own OS's leg alone, not the other OSes' builds.
        const gate = addonOf(name);
        assert.equal(needsOf(name)[0], gate, `${name} must wait for the coc-native build`);
        assert.ok(jobOf(name).if.includes(`needs.${gate}.result == 'success'`), `${name} must run only once ${gate} succeeded`);
        assert.ok(stepsOf(name).some((step) => /^coc-native-/.test(step.with?.name ?? "")), `${name} must download the coc-native artifact`);
        assert.doesNotMatch(jobBlock(ci, name), /COC_NATIVE[=:] ?'?0'?/, `${name} cannot disable the addon — the COC_NATIVE=0 opt-out is gone`);
    }
});

// `build:native` produces two artifacts: the dlopen'd addon and the spawned
// `coc-symbols-lsp` stdio server. Once the HTTP symbol-index lane was removed,
// that server became the only thing answering C-family navigation — so an
// upload that carries just *.node leaves the e2e suite peeking at an index
// nobody built, and the resolver calls it "not built for this platform".
// release.yml already ships both; this is the same invariant for CI.
test("the coc-server artifact carries the symbols language server, and every consumer downloads it", () => {
    const job = jobBlock(ci, "coc-server");
    assert.match(job, /name: coc-server-\$\{\{ matrix\.os \}\}\n\s+path: \|\n\s+packages\/coc-native\/coc-symbols-lsp\.\*\n\s+packages\/coc-native\/coc-server\.\*/,
        "the upload must list the symbols server beside coc-server");
    const names = loadAction("native-artifact").runs.steps.filter((step) => step.uses === "actions/download-artifact@v4").map((step) => step.with.name);
    assert.deepEqual(names, ["coc-native-${{ inputs.os }}", "coc-server-${{ inputs.os }}"]);
});

// Dec 26: forge-test's coc-tool-bridge test began to start coc-server and
// failed with EACCES, since a download drops the executable bit and only
// some jobs named it. Every job that downloads coc-server can run it.
test("every job that downloads coc-server can run it", () => {
    const steps = loadAction("native-artifact").runs.steps;
    const chmod = steps.find((step) => /^chmod \+x /.test(step.run ?? ""));
    assert.ok(chmod, "the action marks binaries executable");
    assert.equal(chmod.if, "runner.os != 'Windows'", "not only when a job names extra binaries");
    assert.match(chmod.run, /^chmod \+x coc-server\.\* /);
    assert.ok(steps.indexOf(chmod) > steps.findLastIndex((step) => step.uses === "actions/download-artifact@v4"));
});

// `if-no-files-found: error` only fires when every pattern misses, so an upload
// listing two binaries stays green having shipped one. That is not theoretical:
// the coc-native suite runs the real `buildSymbolsLsp` against this directory,
// and a version of it removed the server afterwards — the artifact uploaded
// fine and the e2e suite failed four jobs later on a peek that never opened.
// The check belongs between the suite and the upload, or it proves nothing.
test("the coc-native and coc-server jobs verify their binaries after their tests and before the upload", () => {
    const job = jobBlock(ci, "coc-native");
    const tests = job.indexOf("npm run test:run -w packages/coc-native");
    const verify = job.indexOf("ls packages/coc-native/coc-native.*.node");
    const upload = job.indexOf("uses: actions/upload-artifact@v4");
    assert.notEqual(verify, -1, "coc-native must verify the addon exists");
    assert.match(job, /ls packages\/coc-native\/coc-native-sdks\.\*\.node/, "coc-native must verify the SDK addon exists");
    assert.ok(tests < verify, "the verification must run after the suite that can delete a binary");
    assert.ok(verify < upload, "the verification must run before the upload");
    const server = jobBlock(ci, "coc-server");
    const serverTests = server.indexOf("npm run test:run -w packages/coc-native");
    const lsp = server.indexOf("ls packages/coc-native/coc-symbols-lsp.*");
    const front = server.indexOf("ls packages/coc-native/coc-server.*");
    const serverUpload = server.indexOf("uses: actions/upload-artifact@v4");
    assert.ok(serverTests !== -1 && serverTests < lsp && serverTests < front, "coc-server verifies both binaries after its tests");
    assert.ok(lsp < serverUpload && front < serverUpload, "and before the upload");
});

// Artifact download does not preserve the executable bit. The addon is loaded
// with dlopen and does not need one; this binary is spawned, and without the
// chmod it fails at exec with EACCES — which the host reports as a server that
// would not start, a long way from the packaging step that caused it.
test("every job that spawns the symbols language server restores its executable bit", () => {
    for (const name of ["e2e"]) {
        const steps = stepsOf(name);
        const download = steps.findIndex((step) => /^coc-native-/.test(step.with?.name ?? ""));
        const chmod = steps.findIndex((step) => /chmod \+x .*coc-symbols-lsp\.\*/.test(step.run ?? ""));
        assert.notEqual(chmod, -1, `${name} must chmod +x the symbols language server`);
        assert.ok(download < chmod, `${name} must download the artifact before the chmod`);
        assert.equal(steps[chmod]["working-directory"], "packages/coc-native");
    }
});

// The WKWebView helper is macOS-only and spawned. Its crate is tested in its
// own repo (submodule sdks/skiff); CI builds the debug binary the real-helper
// suite spawns, ships both darwin arches, and runs the real-WKWebView e2e with
// the helper made executable again.
test("macOS CI builds and runs the real WKWebView helper", () => {
    const native = jobBlock(ci, "coc-native");
    const checks = jobBlock(ci, "native-rust-checks");
    assert.doesNotMatch(checks, /-p skiff\b|skiff\/Cargo\.toml/, "skiff's lint and tests run in its own repo");
    const debugBuild = native.indexOf("cargo build --locked --manifest-path packages/coc-native/sdks/skiff/Cargo.toml --target-dir packages/coc-native/rust/target\n");
    assert.ok(debugBuild >= 0 && debugBuild < native.indexOf("npm run test:run -w packages/coc-native"),
        "the debug helper must exist before the real-helper suite");
    assert.match(native, /CARGO_BUILD_TARGET=x86_64-apple-darwin node scripts\/build-wkwebview\.mjs/);
    for (const arch of ["arm64", "x64"]) {
        const verify = native.indexOf(`test -f packages/coc-native/skiff.darwin-${arch}`);
        assert.ok(verify > native.indexOf("npm run test:run -w packages/coc-native")
            && verify < native.indexOf("uses: actions/upload-artifact@v4"), `the ${arch} helper must be verified before upload`);
    }
    assert.match(native, /packages\/coc-native\/skiff\.darwin-\*/);
    const desktop = stepsOf("coc-desktop-test");
    const chmod = desktop.findIndex((step) => /^chmod \+x .*skiff\.darwin-\*/.test(step.run ?? ""));
    const download = desktop.findIndex((step) => step.with?.name === "coc-native-${{ matrix.os }}");
    const tests = desktop.findIndex((step) => /npm run test:run/.test(step.run ?? ""));
    assert.ok(download < chmod && chmod < tests, "coc-desktop-test must restore the helper's executable bit before the tests");
    const live = desktop.find((step) => step.name === "Run live browser engine contracts");
    assert.equal(live.if, "matrix.os != 'ubuntu-latest' && (runner.os != 'macOS' || github.event_name != 'pull_request')");
    for (const spec of ["browser-engines", "browser-control-workflow", "browser-annotation-capture-wkwebview", "wkwebview-approval", "wkwebview-window"]) {
        assert.ok(live.run.includes(`test/e2e/${spec}.e2e.test.ts`), `the native selector must run ${spec}`);
    }
    const frames = desktop.find((step) => step.name === "Run live WKWebView frame-control contract");
    assert.equal(frames.if, "runner.os == 'macOS' && github.event_name != 'pull_request'");
    assert.equal(frames.run, "npm run test:run -- test/e2e/browser-frame-control.e2e.test.ts");
    assert.deepEqual(frames.env, { COC_DESKTOP_E2E: "1", COC_BROWSER_FRAME_ENGINES: "wkwebview" },
        "macOS CI must run the frame-control e2e on the real WKWebView helper");
});

test("the cross-platform coc suite uses its matching addon", () => {
    const job = jobBlock(ci, "coc-test");
    assert.match(job, /name: coc-native-\$\{\{ matrix\.os \}\}/);
});

test("macOS CI builds and consumes native artifacts on the same pinned ARM64 runner", () => {
    for (const name of ["coc-native-macos", "forge-test-macos", "coc-test-macos", "coc-desktop-test-macos"]) {
        const runners = new Set(jobBlock(ci, name).match(/\bmacos-(?!go\b)[\w-]+/g));
        assert.deepEqual(runners, new Set(["macos-15"]),
            `${name} must use the ARM64 pool and match the native artifact's architecture`);
        assert.equal(jobOf(name)["runs-on"], "${{ matrix.os }}");
        if (name !== "coc-native-macos") assert.ok(downloadsOwnAddon(name), `${name} must download its own platform's addon`);
    }
});

// One key format for every job: an OS-only key restores another
// architecture's native npm dependencies, and two formats store the same
// node_modules twice in a cache budget the Rust caches already strain.
test("every node_modules cache is keyed by OS and architecture", () => {
    const keys = [];
    for (const name of Object.keys(ciWorkflow.jobs)) {
        for (const step of stepsOf(name)) {
            if (/-node-modules-/.test(step.with?.key ?? "")) keys.push(step.with.key);
        }
    }
    assert.ok(keys.length >= 6, `expected the node_modules caches, found ${keys.length}`);
    for (const key of keys) {
        assert.equal(key, "${{ runner.os }}-${{ runner.arch }}-node-modules-${{ runner.os == 'Linux' && 'glibc-' || '' }}${{ hashFiles('package-lock.json') }}");
    }
});

// A node_modules copy saved on a pull request is private to it; at ~900 MB per
// OS those copies overflowed the 10 GB cache and evicted main's native
// binaries. Pull requests restore only; main warms the cache on every push.
test("node_modules is saved from main only, and every push warms it", () => {
    const steps = loadAction("node-deps").runs.steps;
    assert.ok(!steps.some((step) => /^actions\/cache@/.test(step.uses ?? "")), "node-deps must not save from pull requests");
    const restore = steps.find((step) => step.id === "cache");
    assert.match(restore.uses, /^actions\/cache\/restore@/);
    const save = steps.find((step) => /^actions\/cache\/save@/.test(step.uses ?? ""));
    assert.ok(save, "node-deps saves on main");
    assert.equal(save.if, "steps.cache.outputs.cache-hit != 'true' && github.event_name != 'pull_request'");
    assert.equal(save.with.key, "${{ steps.cache.outputs.cache-primary-key }}");
    assert.equal(save.with.path, restore.with.path);
    const warm = jobOf("node-modules-warm");
    assert.equal(warm.if, "inputs.warm == true");
    assert.deepEqual(warm.strategy.matrix.os, ["ubuntu-latest", "macos-15", "windows-latest"]);
    assert.ok(jobOf("node-modules-warm").steps.some((step) => step.uses === "./.github/actions/node-deps"));
});

// Dec 26: `wsl --install` failed on a 503 from Microsoft's distribution list,
// and hung 35 minutes once. Main keeps one checked file; the suites import it.
test("the WSL suites import one distribution main keeps, checked by its hash", () => {
    const warm = jobOf("wsl-distro-warm");
    const suites = jobOf("wsl-sandbox-test");
    assert.equal(warm.if, "inputs.warm == true", "only main saves it");
    for (const key of ["WSL_DISTRO_URL", "WSL_DISTRO_SHA256"]) {
        assert.equal(suites.env[key], warm.env[key], `${key} is the same in both jobs`);
    }
    assert.match(warm.env.WSL_DISTRO_SHA256, /^[0-9a-f]{64}$/);
    assert.match(warm.env.WSL_DISTRO_URL, /^https:\/\/releases\.ubuntu\.com\/[\d.]+\/ubuntu-[\d.]+-wsl-amd64\.wsl$/, "a fixed version");
    const cached = (steps) => steps.filter((step) => /^actions\/cache\/(restore|save)@/.test(step.uses ?? ""));
    for (const step of [...cached(warm.steps), ...cached(suites.steps)]) {
        assert.deepEqual(
            { path: step.with.path, key: step.with.key, crossOs: step.with.enableCrossOsArchive },
            { path: ".wsl/distro.wsl", key: "wsl-distro-${{ env.WSL_DISTRO_SHA256 }}", crossOs: true },
        );
    }
    assert.ok(!cached(suites.steps).some((step) => step.uses.startsWith("actions/cache/save@")), "a test run never saves it");
    const downloads = [...warm.steps, ...suites.steps].filter((step) => step.name === "Download the distribution");
    assert.equal(downloads.length, 2);
    for (const step of downloads) {
        assert.ok(step["timeout-minutes"] <= 5, "a missing file fails in minutes");
        assert.match(step.run, /--max-time 240/);
    }
    assert.match(downloads[0].run, /sha256sum --check --strict/);
    const install = suites.steps.find((step) => step.name === "Install the distribution with an ordinary user");
    assert.ok(install["timeout-minutes"] <= 10);
    assert.match(install.run, /Get-FileHash .*\n[\s\S]*-ne \$env:WSL_DISTRO_SHA256/);
    assert.match(install.run, /wsl --import \$env:COC_WSL_DISTRO /);
    assert.doesNotMatch(install.run, /wsl --install/, "nothing is fetched from Microsoft");
});

test("the Rust target cache is saved from main only", () => {
    const step = stepsOf("native-rust-checks").find((candidate) => candidate.uses === "Swatinem/rust-cache@v2");
    assert.ok(step, "native-rust-checks caches its Rust build");
    assert.equal(step.uses, "Swatinem/rust-cache@v2");
    // Only a job that ran every part saves: an entry with half the build would
    // keep the OS's key.
    assert.equal(step.with["save-if"], "${{ github.ref == 'refs/heads/main' && !matrix.part }}");
});

test("desktop browser control builds its server contracts and runs the live relay workflow on every platform", () => {
    const job = jobBlock(ci, "coc-desktop-test");
    const server = job.indexOf("name: Unpack the server build output");
    const desktop = job.indexOf("working-directory: packages/coc-desktop");
    assert.ok(server >= 0 && server < desktop, "server/client contracts and SPA artifacts must exist before desktop fixtures");
    assert.match(jobBlock(ci, "build-server"), /npm run build -w packages\/coc\n/, "build-server must build the server, SPA and contracts");
    for (const name of ["browser-control-page", "browser-control-relay", "browser-control-workflow"]) {
        assert.equal(job.split(`test/e2e/${name}.e2e.test.ts`).length - 1, 2,
            `${name} must run in both the headless Linux and native macOS/Windows selectors`);
    }
    assert.deepEqual(jobOf("coc-desktop-test").strategy.matrix.os, ["ubuntu-latest"]);
    assert.deepEqual(jobOf("coc-desktop-test-windows").strategy.matrix.os, ["windows-latest"]);
    assert.deepEqual(jobOf("coc-desktop-test-macos").strategy.matrix.os, ["macos-15"]);
});

// The only CI check that launches the real desktop app against its forked
// server; the delayed-readiness seam proves Desktop waits past 30s. It needs
// the addon (the server dies without it), the built server/SPA and desktop
// dist, an explicit opt-in (plain `test:run` must never launch Electron),
// a bounded step, and its sandbox uploaded when it fails.
test("Windows desktop CI launches the real app against a late-ready forked server", () => {
    const steps = stepsOf("coc-desktop-test");
    const at = steps.findIndex((step) => step.name === "Run desktop startup smoke (delayed server readiness)");
    assert.notEqual(at, -1, "coc-desktop-test must run the startup smoke");
    const smoke = steps[at];
    assert.equal(smoke.if, "matrix.os == 'windows-latest'");
    assert.ok(Number.isInteger(smoke["timeout-minutes"]));
    assert.equal(smoke.run, "npm run test:run -- test/e2e/desktop-startup.e2e.test.ts");
    assert.equal(smoke.env.COC_DESKTOP_STARTUP_SMOKE, "1");
    assert.equal(smoke.env.COC_DESKTOP_STARTUP_SMOKE_DIR, "${{ runner.temp }}/coc-desktop-startup-smoke");
    const download = steps.findIndex((step) => step.with?.name === "coc-native-${{ matrix.os }}");
    const builds = steps.findIndex((step) => step.name === "Unpack the server build output");
    assert.ok(stepsOf("build-server").some((step) => /npm run build -w packages\/coc\n[^]*npm run build -w packages\/coc-desktop/.test(step.run ?? "")),
        "build-server must build the server, SPA and desktop");
    assert.ok(download >= 0 && download < at, "the addon must be downloaded before the startup smoke");
    assert.ok(builds >= 0 && builds < at, "the server, SPA and desktop must be built before the startup smoke");
    const upload = steps[at + 1];
    assert.equal(upload.if, "failure() && matrix.os == 'windows-latest'");
    assert.equal(upload.with.path, "${{ runner.temp }}/coc-desktop-startup-smoke/");
    const spec = readFileSync(new URL("../packages/coc-desktop/test/e2e/desktop-startup.e2e.test.ts", import.meta.url), "utf8");
    assert.match(spec, /const skip = process\.env\.COC_DESKTOP_STARTUP_SMOKE !== '1';/);
    assert.match(spec, /const DELAY_MS = (\d+)_000;/);
    const delay = Number(spec.match(/const DELAY_MS = (\d+)_000;/)[1]);
    assert.ok(delay > 30 && delay < 120, "the readiness delay must sit between 30s and the 120s allowance");
});

// forge compiles against @plusplusoneplusplus/coc-native (git and the agent
// contract types), and its dist/ is generated, not committed — so a job that
// runs `tsc` over forge before building the addon package fails with TS2307
// rather than a test failure. Ordering, not just presence, is what the build
// depends on.
//
// Only the jobs that still name both steps are in this list. coc-test unpacks
// the tarball build-shared produced; build-shared and e2e both delegate the
// ordering to a prebuild.mjs (forge's and packages/coc's), whose
// REQUIRED_BUILD_WORKSPACES order prebuild.test.ts checks against the real
// package.json dependency edges. scripts/shared-build-workflow.test.mjs pins
// that those jobs really do go through prebuild.
const BUILDS_FORGE = ["forge-test"];

test("every job that builds forge builds the addon package first", () => {
    for (const name of BUILDS_FORGE) {
        const job = jobBlock(ci, name);
        const native = job.indexOf("npm run build -w packages/coc-native");
        const forge = job.indexOf("npm run build -w packages/forge");
        assert.notEqual(native, -1, `${name} must build the coc-native package`);
        assert.notEqual(forge, -1, `${name} must build the forge package`);
        assert.ok(native < forge, `${name} must build coc-native before forge`);
    }
});

// The forge suite reads git through the addon, and it has no
// JavaScript lane — without the binary every git test throws
// NativeAddonLoadError instead of running.
const READS_GIT_NATIVELY = ["forge-test", "forge-test-windows", "forge-test-macos"];

test("the suites that read git natively download the addon", () => {
    for (const name of READS_GIT_NATIVELY) {
        assert.ok(needsOf(name).includes(addonOf(name)), `${name} must wait for the coc-native build`);
        assert.ok(downloadsOwnAddon(name), `${name} must download its platform addon`);
    }
});

// The addon spawns processes, so Rust std records a GLIBC_2.39 dependency on it
// when it is built against the runner's glibc — and the server image is older
// than that, which is a "version `GLIBC_2.39' not found" at startup rather than
// a test failure. The linux binary has to be built against the image's own
// glibc, in both workflows, or the one we ship cannot load it.
test('the linux addon is built against the glibc the image ships', () => {
    assert.equal(jobOf('coc-native-linux').container.image, '${{ matrix.container }}', 'ci.yml: coc-native-linux must honour its container');
    assert.ok(jobOf('coc-native-linux').strategy.matrix.container.every((image) => MIRRORED_NODE.test(image)),
        'ci.yml: coc-native-linux must build in the bookworm container mirrored to ghcr.io');
    for (const name of ['native-rust-checks', 'native-rust-warm']) {
        assert.ok(jobOf(name).strategy.matrix.include.some((entry) => entry.os.startsWith('ubuntu') && MIRRORED_NODE.test(entry.container)),
            `ci.yml: ${name} linux entry must build in the bookworm container mirrored to ghcr.io`);
    }
    const release = readFileSync(new URL('../.github/workflows/release.yml', import.meta.url), 'utf8');
    const block = jobBlock(release, 'build-native');
    assert.match(block, /^    container: \$\{\{ matrix\.container \}\}$/m, 'release.yml: build-native must honour a per-entry container');
    assert.ok(block.split('\n').some(line => /container: node:\d+-bookworm/.test(line)), 'release.yml: the linux entry must build in a bookworm container');
});

// Anonymous pulls from public.ecr.aws and Docker Hub are limited per address,
// and GitHub's shared runners use the limit up ("Data limit exceeded" before
// the job starts). ci-images.yml copies the image to ghcr.io, which Actions
// pulls without a limit, so every container job reads that copy, signed in.
const MIRRORED_NODE = /^ghcr\.io\/plusplusoneplusplus\/shortcuts\/ci-node:\d+-bookworm$/;

test('container jobs pull the ghcr.io copy that ci-images.yml publishes', () => {
    const mirror = readFileSync(new URL('../.github/workflows/ci-images.yml', import.meta.url), 'utf8');
    const containerJobs = Object.entries(ciWorkflow.jobs).filter(([, job]) => job.container);
    assert.ok(containerJobs.length >= 3, 'expected the native container jobs');
    for (const [name, job] of containerJobs) {
        if (typeof job.container === 'string' || !/matrix\.container/.test(job.container.image)) continue;
        assert.deepEqual(job.container.credentials, { username: '${{ github.actor }}', password: '${{ github.token }}' },
            `ci.yml: ${name} must sign in to pull from ghcr.io`);
        const images = [].concat(job.strategy.matrix.container ?? [], (job.strategy.matrix.include ?? []).map((e) => e.container)).filter(Boolean);
        for (const image of images) {
            assert.match(image, MIRRORED_NODE, `ci.yml: ${name} must use the ghcr.io copy, not ${image}`);
            const tag = image.split(':')[1];
            assert.ok(mirror.includes(`ci-node:${tag}`), `ci-images.yml must publish ci-node:${tag}`);
        }
    }
});

test('every linux build entry names a container', () => {
    const release = readFileSync(new URL('../.github/workflows/release.yml', import.meta.url), 'utf8');
    // One `- runner: ubuntu-*` per linux triple, each followed by a container.
    const entries = jobBlock(release, 'build-native').split(/\n(?=          - )/).slice(1);
    for (const entry of entries.filter(e => /runner: ubuntu/.test(e))) {
        assert.match(entry, /container: node:\d+-bookworm/,
            `a linux release entry builds without the bookworm container:\n${entry}`);
    }
});

// A container job runs git as root against a checkout the runner user owns, so
// git rejects the repository for dubious ownership. `git diff` does not report
// that as an error — it falls back to `--no-index`, prints its usage and exits
// non-zero, which the bindings check reads as a stale generated file. Any job
// that both runs in a container and runs git against the workspace has to mark
// it safe first.
test('a containerised job trusts the workspace before running git on it', () => {
    assert.equal(jobOf('coc-native-linux').container.image, '${{ matrix.container }}');
    const job = jobBlock(ci, 'coc-native');
    const trust = job.indexOf('safe.directory');
    const usesGit = job.indexOf('git diff --exit-code');
    assert.notEqual(trust, -1, 'coc-native must mark the workspace safe.directory');
    assert.ok(trust < usesGit, 'the workspace must be trusted before git reads it');
});

// ── The serve loop's addon freshness check ────────────────────────────────────

// Nothing in the local build path compiles the Rust addon: `coc:link` never
// mentions it, and coc-native's `build` is plain tsc. Without ensure:native the
// daemon restarts onto whatever `.node` happens to be on disk — stale, or on a
// fresh clone absent, which the loader treats as fatal.
test('both serve loops refresh the addon before building the packages', () => {
    for (const loop of ['coc-serve-loop.sh', 'coc-serve-loop.ps1']) {
        const script = readFileSync(new URL(`./${loop}`, import.meta.url), 'utf8');
        const ensure = script.indexOf('npm run ensure:native');
        const link = script.indexOf('npm run coc:link');
        assert.notEqual(ensure, -1, `${loop} must run npm run ensure:native`);
        assert.notEqual(link, -1, `${loop} must run npm run coc:link`);
        assert.ok(ensure < link, `${loop} must refresh the addon before coc:link`);
    }
});

const serveLoopScript = readFileSync(new URL('./coc-serve-loop.sh', import.meta.url), 'utf8');
const buildFunction = serveLoopScript.slice(serveLoopScript.indexOf('native_stage_dir() {'), serveLoopScript.indexOf('\n# ── Dev Tunnel host process'));
const haveBash = spawnSync('bash', ['--version']).status === 0;

// Exercise only the build function. npm is a shell stub: no installs, links,
// services or retries run, and each phase has a distinct failure status.
for (const [phase, message] of [
    [1, 'npm install failed'],
    [2, 'Native addon build failed'],
    [3, 'Build failed'],
    [4, 'Post-link npm install failed'],
]) {
    test(`build loop reports the real failure status for phase ${phase}`, { skip: !haveBash }, () => {
        const status = 20 + phase;
        const dir = mkdtempSync(join(tmpdir(), 'build-loop-'));
        mkdirSync(join(dir, 'packages', 'coc-native'), { recursive: true });
        try {
            const result = spawnSync('bash', ['-s'], {
                encoding: 'utf8',
                env: { ...process.env, REPO_ROOT: dir },
                input: `set -euo pipefail
${buildFunction}
calls=0
npm() {
    calls=$((calls + 1))
    if [[ "$calls" == ${phase} ]]; then return ${status}; fi
    return 0
}
if build_coc; then exit 99; else rc=$?; fi
[[ "$rc" == 1 && "$calls" == ${phase} ]]
`,
            });
            assert.equal(result.status, 0, result.stdout + result.stderr);
            assert.ok(result.stdout.includes(`${message} with exit code ${status}.`), result.stdout);
            assert.ok(!result.stdout.includes('Build succeeded.'), result.stdout);
        } finally {
            rmSync(dir, { recursive: true, force: true });
        }
    });
}

test('build loop completes all four phases on success', { skip: !haveBash }, () => {
    const dir = mkdtempSync(join(tmpdir(), 'build-loop-'));
    mkdirSync(join(dir, 'packages', 'coc-native'), { recursive: true });
    try {
        const result = spawnSync('bash', ['-s'], {
            encoding: 'utf8',
            env: { ...process.env, REPO_ROOT: dir },
            input: `set -euo pipefail
${buildFunction}
calls=0
npm() { calls=$((calls + 1)); }
build_coc
[[ "$calls" == 4 ]]
`,
        });
        assert.equal(result.status, 0, result.stdout + result.stderr);
        assert.ok(result.stdout.includes('Build succeeded.'), result.stdout);
    } finally {
        rmSync(dir, { recursive: true, force: true });
    }
});

test('build cache only skips an unchanged successful build', { skip: !haveBash }, () => {
    const dir = mkdtempSync(join(tmpdir(), 'build-cache-'));
    const repo = join(dir, 'repo');
    mkdirSync(join(repo, 'packages', 'coc-native'), { recursive: true });
    const git = (...args) => {
        const result = spawnSync('git', args, { cwd: repo, encoding: 'utf8' });
        assert.equal(result.status, 0, result.stderr);
    };
    const run = (extra = '', env = {}) => spawnSync('bash', ['-s'], {
        encoding: 'utf8',
        env: { ...process.env, REPO_ROOT: repo, CALLS: join(dir, 'calls'), ...env },
        input: `set -euo pipefail
${buildFunction}
build_outputs_exist() { return 0; }
node() { if [[ "$1" == --version ]]; then echo "\${TEST_NODE_VERSION:-v1}"; else command node "$@"; fi; }
git() {
    if [[ "\${HIDE_STATUS:-}" == 1 && "$3" == status ]]; then return 0; fi
    command git "$@"
}
npm() {
    echo "$*" >> "$CALLS"
    if [[ "\${INTERRUPT_BUILD:-}" == 1 ]]; then kill -KILL $$; fi
    if [[ "\${FAIL_BUILD:-}" == 1 ]]; then return 42; fi
}
${extra}
build_coc
`,
    });
    const build = (extra = '', env = {}) => {
        const result = run(extra, env);
        assert.equal(result.status, 0, result.stdout + result.stderr);
        return result.stdout;
    };
    const callCount = () => existsSync(join(dir, 'calls')) ? readFileSync(join(dir, 'calls'), 'utf8').trim().split('\n').length : 0;
    try {
        git('init', '-q');
        writeFileSync(join(repo, '.gitignore'), '.cache/\npackages/coc-native/.native-stage.lockfile\n');
        writeFileSync(join(repo, 'package-lock.json'), 'lock 1\n');
        writeFileSync(join(repo, 'source'), 'source 1\n');
        git('add', '.');
        git('-c', 'user.name=Test', '-c', 'user.email=test@example.com', 'commit', '-qm', 'initial');
        assert.match(build(), /Rebuilding: no successful build mark/);
        assert.equal(callCount(), 4);
        assert.match(build(), /Build is current/);
        assert.equal(callCount(), 4);

        git('-c', 'user.name=Test', '-c', 'user.email=test@example.com', 'commit', '--allow-empty', '-qm', 'next');
        assert.match(build(), /Rebuilding: new commit [a-f0-9]{40}/);
        writeFileSync(join(repo, 'source'), 'dirty\n');
        assert.match(build(), /Rebuilding: working tree has changed files/);
        git('restore', 'source');
        assert.match(build(), /Build succeeded/);

        writeFileSync(join(repo, 'untracked'), 'new\n');
        writeFileSync(join(repo, 'untracked-two'), 'new\n');
        assert.match(build(), /Rebuilding: 2 untracked files \(first: untracked\)/);
        assert.match(build(), /Rebuilding: 2 untracked files \(first: untracked\)/);
        rmSync(join(repo, 'untracked'));
        rmSync(join(repo, 'untracked-two'));
        assert.match(build(), /Build succeeded/);

        writeFileSync(join(repo, 'package-lock.json'), 'lock 2\n');
        assert.match(build('', { HIDE_STATUS: '1' }), /Rebuilding: lockfile changed/);
        assert.match(build('', { HIDE_STATUS: '1' }), /Build is current/);
        assert.match(build('', { HIDE_STATUS: '1', TEST_NODE_VERSION: 'v2' }), /Rebuilding: Node version changed/);
        assert.match(build('FORCE_BUILD=true', { HIDE_STATUS: '1', TEST_NODE_VERSION: 'v2' }), /Build succeeded/);

        const interrupted = run('FORCE_BUILD=true', { HIDE_STATUS: '1', TEST_NODE_VERSION: 'v2', INTERRUPT_BUILD: '1' });
        assert.equal(interrupted.signal, 'SIGKILL', interrupted.stdout + interrupted.stderr);
        assert.match(build('', { HIDE_STATUS: '1', TEST_NODE_VERSION: 'v2' }), /Rebuilding: no successful build mark/);
        assert.match(build('', { HIDE_STATUS: '1', TEST_NODE_VERSION: 'v2' }), /Build is current/);

        const failed = run('FORCE_BUILD=true', { HIDE_STATUS: '1', TEST_NODE_VERSION: 'v2', FAIL_BUILD: '1' });
        assert.notEqual(failed.status, 0, failed.stdout + failed.stderr);
        assert.ok(!existsSync(join(repo, '.cache', 'coc-serve-loop-build')));
        assert.match(build('', { HIDE_STATUS: '1', TEST_NODE_VERSION: 'v2' }), /Build succeeded/);
        assert.match(build('', { HIDE_STATUS: '1', TEST_NODE_VERSION: 'v2' }), /Build is current/);

        assert.match(build('mkdir "$(native_stage_dir)"; if build_is_current; then exit 90; fi; rmdir "$(native_stage_dir)"', { HIDE_STATUS: '1', TEST_NODE_VERSION: 'v2' }), /Build is current/);
        assert.match(build('touch "$REPO_ROOT/packages/coc-native/.native-prebuilt-pending"; if build_is_current; then exit 90; fi; rm "$REPO_ROOT/packages/coc-native/.native-prebuilt-pending"', { HIDE_STATUS: '1', TEST_NODE_VERSION: 'v2' }), /Build is current/);
        git('update-index', '--assume-unchanged', 'source');
        assert.match(build('', { HIDE_STATUS: '1', TEST_NODE_VERSION: 'v2' }), /Build succeeded/);
        assert.ok(!existsSync(join(repo, '.cache', 'coc-serve-loop-build')));
        git('update-index', '--no-assume-unchanged', 'source');
    } finally {
        rmSync(dir, { recursive: true, force: true });
    }
});

test('serve-loop builds skip repeated prebuild dependencies but still write build info', () => {
    const dir = mkdtempSync(join(tmpdir(), 'single-pass-prebuild-'));
    try {
        const bin = join(dir, 'bin');
        mkdirSync(bin);
        writeFileSync(join(bin, 'npm'), '#!/bin/sh\necho unexpected >> "$CALLS"\nexit 99\n', { mode: 0o755 });
        writeFileSync(join(dir, 'package.json'), '{"version":"1.0.0"}\n');
        for (const name of ['forge', 'coc']) {
            const scripts = join(dir, 'packages', name, 'scripts');
            mkdirSync(scripts, { recursive: true });
            cpSync(fileURLToPath(new URL(`../packages/${name}/scripts/prebuild.mjs`, import.meta.url)), join(scripts, 'prebuild.mjs'));
            const result = spawnSync(process.execPath, ['-e', 'import(process.argv[1]).then(m => m.runPrebuild())', join(scripts, 'prebuild.mjs')], {
                encoding: 'utf8',
                env: { ...process.env, PATH: `${bin}:${process.env.PATH}`, CALLS: join(dir, 'calls'), COC_BUILD_DEPS_ALREADY_BUILT: '1', COC_BUILD_COMMIT: 'test-commit' },
            });
            assert.equal(result.status, 0, result.stdout + result.stderr);
        }
        assert.ok(!existsSync(join(dir, 'calls')), 'dependency builds must not run again');
        assert.match(readFileSync(join(dir, 'packages/coc/src/server/core/build-info.ts'), 'utf8'), /test-commit/);
    } finally {
        rmSync(dir, { recursive: true, force: true });
    }
});

test('build cache checks real output paths and rejects missing native binaries', { skip: !haveBash }, () => {
    const dir = mkdtempSync(join(tmpdir(), 'build-cache-outputs-'));
    const native = join(dir, 'packages', 'coc-native');
    const bin = join(dir, 'bin');
    try {
        mkdirSync(native, { recursive: true });
        mkdirSync(bin);
        symlinkSync(fileURLToPath(new URL('../node_modules', import.meta.url)), join(dir, 'node_modules'), 'dir');
        cpSync(fileURLToPath(new URL('../packages/coc-native/scripts', import.meta.url)), join(native, 'scripts'), { recursive: true });
        for (const [name, output] of [
            ['coc-native', 'src/index.js'], ['coc-core', 'index.js'], ['coc-shared', 'index.js'],
            ['forge', 'index.js'], ['coc-api', 'index.js'], ['coc', 'index.js'], ['coc-dashboard', 'bundle.js'],
        ]) {
            const file = join(dir, 'packages', name, 'dist', output);
            mkdirSync(join(file, '..'), { recursive: true });
            writeFileSync(file, '');
        }
        for (const file of [...builtBinaryPaths(native), sdksBinaryPath(native)]) writeFileSync(file, 'binary');
        chmodSync(join(dir, 'packages/coc/dist/index.js'), 0o755);
        symlinkSync(join(dir, 'packages/coc/dist/index.js'), join(bin, 'coc'));
        writeFileSync(join(dir, '.gitignore'), 'bin/\nnode_modules/\n.cache/\npackages/\n');
        writeFileSync(join(dir, 'package-lock.json'), 'lock\n');
        for (const args of [['init', '-q'], ['add', '.'], ['-c', 'user.name=Test', '-c', 'user.email=test@example.com', 'commit', '-qm', 'initial']]) {
            const result = spawnSync('git', args, { cwd: dir, encoding: 'utf8' });
            assert.equal(result.status, 0, result.stderr);
        }
        const run = (extra = '') => spawnSync('bash', ['-s'], {
            encoding: 'utf8',
            env: { ...process.env, REPO_ROOT: dir, PATH: `${bin}:${process.env.PATH}` },
            input: `set -euo pipefail
${buildFunction}
npm() { return 0; }
${extra}
build_coc
`,
        });
        const first = run();
        assert.equal(first.status, 0, first.stdout + first.stderr);
        assert.ok(existsSync(join(dir, '.cache/coc-serve-loop-build')));
        const second = run();
        assert.equal(second.status, 0, second.stdout + second.stderr);
        assert.match(second.stdout, /Build is current/);
        rmSync(builtBinaryPaths(native)[0]);
        const missing = run();
        assert.equal(missing.status, 0, missing.stdout + missing.stderr);
        assert.doesNotMatch(missing.stdout, /Build is current/);
        assert.ok(!existsSync(join(dir, '.cache/coc-serve-loop-build')));
    } finally {
        rmSync(dir, { recursive: true, force: true });
    }
});

test('a change during a build does not leave a cache marker', { skip: !haveBash }, () => {
    const dir = mkdtempSync(join(tmpdir(), 'build-cache-change-'));
    mkdirSync(join(dir, 'packages', 'coc-native'), { recursive: true });
    try {
        for (const args of [['init', '-q'], ['add', '.'], ['-c', 'user.name=Test', '-c', 'user.email=test@example.com', 'commit', '-qm', 'initial']]) {
            if (args[0] === 'add') {
                writeFileSync(join(dir, '.gitignore'), '.cache/\npackages/coc-native/.native-stage.lockfile\n');
                writeFileSync(join(dir, 'package-lock.json'), 'lock\n');
                writeFileSync(join(dir, 'source'), 'before\n');
            }
            const result = spawnSync('git', args, { cwd: dir, encoding: 'utf8' });
            assert.equal(result.status, 0, result.stderr);
        }
        const result = spawnSync('bash', ['-s'], {
            encoding: 'utf8', env: { ...process.env, REPO_ROOT: dir },
            input: `set -euo pipefail
${buildFunction}
build_outputs_exist() { return 0; }
npm() { echo changed > "$REPO_ROOT/source"; }
build_coc
[[ ! -e "$(build_marker)" ]]
`,
        });
        assert.equal(result.status, 0, result.stdout + result.stderr);
    } finally {
        rmSync(dir, { recursive: true, force: true });
    }
});

test('a stage lock held by a killed process does not block a build', { skip: !haveBash }, () => {
    const dir = mkdtempSync(join(tmpdir(), 'native-lock-'));
    mkdirSync(join(dir, 'packages', 'coc-native'), { recursive: true });
    try {
        const env = { ...process.env, REPO_ROOT: dir };
        const killed = spawnSync('bash', ['-s'], {
            encoding: 'utf8', env, input: `set -euo pipefail
${buildFunction}
lock_native_stage
kill -KILL $$
`,
        });
        assert.equal(killed.signal, 'SIGKILL', killed.stdout + killed.stderr);
        assert.ok(existsSync(join(dir, 'packages', 'coc-native', '.native-stage.lockfile')));
        const start = spawnSync('bash', ['-s'], {
            encoding: 'utf8', env, input: `set -euo pipefail
${buildFunction}
npm() { return 0; }
build_coc
`,
        });
        assert.equal(start.status, 0, start.stdout + start.stderr);
        assert.match(start.stdout, /Build succeeded/);
    } finally {
        rmSync(dir, { recursive: true, force: true });
    }
});

test('a stage lock held by a live process blocks a competing build', { skip: !haveBash }, () => {
    const dir = mkdtempSync(join(tmpdir(), 'native-lock-'));
    mkdirSync(join(dir, 'packages', 'coc-native'), { recursive: true });
    try {
        const result = spawnSync('bash', ['-s'], {
            encoding: 'utf8', env: { ...process.env, REPO_ROOT: dir },
            input: `set -euo pipefail
${buildFunction}
lock_native_stage
if bash -s <<'INNER'
${buildFunction}
npm() { echo "unexpected build" >&2; return 99; }
build_coc
INNER
then exit 99; fi
unlock_native_stage
`,
        });
        assert.equal(result.status, 0, result.stdout + result.stderr);
        assert.match(result.stderr, /Native stage is locked/);
        assert.doesNotMatch(result.stderr, /unexpected build/);
    } finally {
        rmSync(dir, { recursive: true, force: true });
    }
});

// --prebuild is the build-while-serving half: it must run only ensure:native and
// exit with its status, so a failed Rust build leaves the old server untouched.
for (const [label, npmStatus, checkStatus] of [['succeeds', 0, 0], ['fails', 31, 0], ['fails when the staged binaries do not verify', 0, 1]]) {
    test(`--prebuild runs only ensure:native and ${label}`, { skip: !haveBash }, () => {
        const dir = mkdtempSync(join(tmpdir(), 'prebuild-'));
        try {
            mkdirSync(join(dir, 'packages', 'coc'), { recursive: true });
            mkdirSync(join(dir, 'bin'));
            mkdirSync(join(dir, 'packages', 'coc-native', 'scripts'), { recursive: true });
            writeFileSync(join(dir, 'packages', 'coc-native', 'scripts', 'check-staged.mjs'), `process.exit(${checkStatus});\n`);
            writeFileSync(join(dir, 'bin', 'npm'), `#!/usr/bin/env bash\necho "npm $*" >> "${dir}/calls"\nexit ${npmStatus}\n`, { mode: 0o755 });
            const scriptPath = fileURLToPath(new URL('./coc-serve-loop.sh', import.meta.url));
            const result = spawnSync('bash', [scriptPath, '--prebuild'], {
                cwd: dir,
                encoding: 'utf8',
                env: { ...process.env, PATH: `${join(dir, 'bin')}:${process.env.PATH}` },
            });
            const ok = npmStatus === 0 && checkStatus === 0;
            assert.equal(result.status, ok ? 0 : 1, result.stdout + result.stderr);
            assert.equal(readFileSync(join(dir, 'calls'), 'utf8'), 'npm run ensure:native\n');
            const marker = join(dir, 'packages', 'coc-native', '.native-stage', '.complete');
            assert.equal(existsSync(marker), ok, 'only a verified build leaves a .complete stage');
            if (!ok) assert.ok(/FAILED at step/.test(result.stdout), result.stdout);
            assert.ok(!result.stdout.includes('Starting coc serve'), result.stdout);
        } finally {
            rmSync(dir, { recursive: true, force: true });
        }
    });
}

function prebuiltFixture() {
    const dir = mkdtempSync(join(tmpdir(), 'prebuilt-update-'));
    const native = join(dir, 'packages', 'coc-native');
    const artifact = join(dir, 'artifact');
    const bin = join(dir, 'bin');
    mkdirSync(join(dir, 'packages', 'coc'), { recursive: true });
    mkdirSync(native, { recursive: true });
    mkdirSync(artifact);
    mkdirSync(bin);
    symlinkSync(fileURLToPath(new URL('../node_modules', import.meta.url)), join(dir, 'node_modules'), 'dir');
    cpSync(fileURLToPath(new URL('../packages/coc-native/scripts', import.meta.url)), join(native, 'scripts'), { recursive: true });
    for (const args of [['init', '-q'], ['-c', 'user.name=Test', '-c', 'user.email=test@example.com', 'commit', '--allow-empty', '-qm', 'fixture']]) {
        const result = spawnSync('git', args, { cwd: dir, encoding: 'utf8' });
        assert.equal(result.status, 0, result.stderr);
    }
    const commit = spawnSync('git', ['rev-parse', 'HEAD'], { cwd: dir, encoding: 'utf8' }).stdout.trim();
    writeFileSync(join(artifact, 'commit'), `${commit}\n`);
    const names = [...builtBinaryPaths(native), sdksBinaryPath(native)].map(file => basename(file));
    for (const name of names) {
        writeFileSync(join(artifact, name), name.startsWith('coc-server.') ? '#!/bin/sh\nexit 0\n' : 'binary', { mode: 0o644 });
    }
    for (const command of ['npm', 'coc']) {
        writeFileSync(join(bin, command), `#!/bin/sh\necho ${command} >> "${dir}/calls"\nexit 99\n`, { mode: 0o755 });
    }
    const run = (...args) => spawnSync('bash', [fileURLToPath(new URL('./coc-serve-loop.sh', import.meta.url)), ...args], {
        cwd: dir, encoding: 'utf8', env: { ...process.env, PATH: `${bin}:${process.env.PATH}` }, timeout: 15_000,
    });
    return { dir, native, artifact, names, run, commit };
}

for (const scenario of ['good folder', 'wrong commit', 'missing binary', 'server does not start']) {
    test(`--prebuilt checks ${scenario} before changing the stage`, { skip: !haveBash }, () => {
        const f = prebuiltFixture();
        try {
            const stage = join(f.native, '.native-stage');
            mkdirSync(stage);
            writeFileSync(join(stage, 'old-stage'), 'keep');
            writeFileSync(join(stage, '.complete'), 'old');
            if (scenario === 'wrong commit') writeFileSync(join(f.artifact, 'commit'), `${'0'.repeat(40)}\n`);
            if (scenario === 'missing binary') {
                rmSync(join(f.artifact, f.names[0]));
                writeFileSync(join(f.native, f.names[0]), 'current is not a substitute');
            }
            if (scenario === 'server does not start') {
                writeFileSync(join(f.artifact, f.names.find(name => name.startsWith('coc-server.'))), '#!/bin/sh\nexit 42\n');
            }
            const result = f.run('--prebuilt', f.artifact);
            if (scenario === 'good folder') {
                assert.equal(result.status, 0, result.stdout + result.stderr);
                assert.ok(existsSync(join(stage, '.complete')));
                assert.equal(readFileSync(join(stage, '.prebuilt-commit'), 'utf8').trim(), f.commit);
                for (const name of f.names) assert.ok(existsSync(join(stage, name)), name);
                assert.ok(!existsSync(join(stage, 'old-stage')));
            } else {
                assert.equal(result.status, 1, result.stdout + result.stderr);
                assert.match(result.stderr, scenario === 'wrong commit' ? /does not match checkout/ : scenario === 'missing binary' ? /missing or invalid binary/ : /does not run on this machine/);
                assert.equal(readFileSync(join(stage, 'old-stage'), 'utf8'), 'keep');
                assert.equal(readFileSync(join(stage, '.complete'), 'utf8'), 'old');
            }
            assert.ok(!existsSync(join(f.dir, 'calls')), 'must not run npm or the server loop');
        } finally {
            rmSync(f.dir, { recursive: true, force: true });
        }
    });
}

test('a prebuilt update is reused for reload and for a failed build retry, without compiling', { skip: !haveBash }, () => {
    const f = prebuiltFixture();
    try {
        const staged = f.run('--prebuilt', f.artifact);
        assert.equal(staged.status, 0, staged.stdout + staged.stderr);
        const result = spawnSync('bash', ['-s'], {
            encoding: 'utf8',
            env: { ...process.env, REPO_ROOT: f.dir },
            input: `set -euo pipefail
${buildFunction}
prepare_native_update
calls=0
npm() {
    echo "$*" >> "$REPO_ROOT/npm-calls"
    calls=$((calls + 1))
    if [[ "$calls" == 2 ]]; then return 42; fi
}
if build_coc; then exit 90; fi
[[ -f "$REPO_ROOT/packages/coc-native/.native-prebuilt-pending" ]]
build_coc
[[ ! -e "$REPO_ROOT/packages/coc-native/.native-prebuilt-pending" ]]
`,
        });
        assert.equal(result.status, 0, result.stdout + result.stderr);
        assert.doesNotMatch(readFileSync(join(f.dir, 'npm-calls'), 'utf8'), /ensure:native/);
        assert.ok(!existsSync(join(f.native, '.native-stage')));
        for (const name of f.names) assert.ok(existsSync(join(f.native, name)), name);
    } finally {
        rmSync(f.dir, { recursive: true, force: true });
    }
});

test('a checkout change after staging aborts the reload without a local build', { skip: !haveBash }, () => {
    const f = prebuiltFixture();
    try {
        const staged = f.run('--prebuilt', f.artifact);
        assert.equal(staged.status, 0, staged.stdout + staged.stderr);
        const commit = spawnSync('git', ['-c', 'user.name=Test', '-c', 'user.email=test@example.com', 'commit', '--allow-empty', '-qm', 'next'], { cwd: f.dir, encoding: 'utf8' });
        assert.equal(commit.status, 0, commit.stderr);
        const result = spawnSync('bash', ['-s'], {
            encoding: 'utf8',
            env: { ...process.env, REPO_ROOT: f.dir },
            input: `set -euo pipefail
${buildFunction}
npm() { echo "unexpected local build" >&2; return 99; }
prepare_native_update
`,
        });
        assert.equal(result.status, 1, result.stdout + result.stderr);
        assert.match(result.stderr, /does not match checkout/);
        assert.doesNotMatch(result.stderr, /unexpected local build/);
        assert.ok(existsSync(join(f.native, '.native-stage', '.complete')));
    } finally {
        rmSync(f.dir, { recursive: true, force: true });
    }
});

test('every use of the release build names its part', () => {
    const dir = new URL('../.github/workflows/', import.meta.url);
    const parts = ['tests', 'addon', 'server'];
    let uses = 0;
    for (const file of readdirSync(dir).filter((name) => /\.ya?ml$/.test(name))) {
        for (const [name, job] of Object.entries(loadWorkflow(file).jobs ?? {})) {
            for (const step of job.steps ?? []) {
                if (!String(step.uses ?? '').endsWith('/actions/native-release-build')) continue;
                uses += 1;
                assert.ok(parts.includes(step.with?.part), `${file} job ${name} builds no known part: ${step.with?.part}`);
            }
        }
    }
    assert.ok(uses >= 5, `found only ${uses} uses of the release build`);
});

test('the manual update workflow uses the release build and the supported glibc baseline', () => {
    const workflow = loadWorkflow('native-update.yml');
    assert.deepEqual(Object.keys(workflow.on), ['workflow_dispatch']);
    const build = workflow.jobs['build-native'];
    assert.equal(build['runs-on'], '${{ matrix.runner }}');
    assert.equal(build.container, '${{ matrix.container }}');
    // The addons and coc-server build side by side; the update waits for both.
    assert.deepEqual(build.needs, ['select', 'native-addon', 'native-server']);
    const partOf = (job) => workflow.jobs[job].steps.find((step) => step.uses?.endsWith('/native-release-build'))?.with?.part;
    assert.equal(partOf('native-addon'), 'addon');
    assert.equal(partOf('native-server'), 'server');
    const text = readFileSync(new URL('../.github/workflows/native-update.yml', import.meta.url), 'utf8');
    assert.match(text, /ubuntu-24\.04-arm.*linux-arm64-gnu.*node:24-bookworm/);
    assert.match(text, /macos-15.*darwin-arm64/);
    assert.match(text, /uses: \.\/\.workflow\/\.github\/actions\/native-release-build/);
    assert.match(text, /GLIBC_2\.36/);
    assert.match(text, /readelf --version-info/);
    assert.match(text, /coc-native-update-\$\{\{ matrix\.triple \}\}/);
});

for (const [label, flag, expected] of [['runs at the lowest priority', undefined, 'nice -n 19\n'], ['can opt out of low priority', '0', null]]) {
    test(`the live prebuild ${label}`, { skip: !haveBash }, () => {
        const dir = mkdtempSync(join(tmpdir(), 'prebuild-nice-'));
        try {
            mkdirSync(join(dir, 'packages', 'coc'), { recursive: true });
            mkdirSync(join(dir, 'packages', 'coc-native', 'scripts'), { recursive: true });
            mkdirSync(join(dir, 'bin'));
            writeFileSync(join(dir, 'packages', 'coc-native', 'scripts', 'check-staged.mjs'), 'process.exit(0);\n');
            writeFileSync(join(dir, 'bin', 'npm'), '#!/usr/bin/env bash\nexit 0\n', { mode: 0o755 });
            writeFileSync(join(dir, 'bin', 'nice'), `#!/usr/bin/env bash\necho "nice $*" >> "${dir}/nice"\nshift 2\nexec "$@"\n`, { mode: 0o755 });
            const scriptPath = fileURLToPath(new URL('./coc-serve-loop.sh', import.meta.url));
            const env = { ...process.env, PATH: `${join(dir, 'bin')}:${process.env.PATH}` };
            if (flag !== undefined) env.COC_PREBUILD_LOW_PRIORITY = flag;
            const result = spawnSync('bash', [scriptPath, '--prebuild'], { cwd: dir, encoding: 'utf8', env });
            assert.equal(result.status, 0, result.stdout + result.stderr);
            const niceLog = join(dir, 'nice');
            if (expected) assert.ok(readFileSync(niceLog, 'utf8').startsWith(expected.trim()));
            else assert.ok(!existsSync(niceLog));
        } finally {
            rmSync(dir, { recursive: true, force: true });
        }
    });
}

test('the loop builds the addon before stopping the server it was asked to update', () => {
    const loop = serveLoopScript.slice(serveLoopScript.indexOf('Update requested'));
    const prebuild = loop.indexOf('prepare_native_update');
    const stop = loop.indexOf('kill -TERM "$SERVER_PID"');
    assert.ok(prebuild !== -1 && stop !== -1 && prebuild < stop, 'prebuild must run before the server is stopped');
    assert.ok(!loop.slice(0, stop).includes('publish_native_stage'), 'staged binaries must not be published while the server runs');
    assert.ok(!loop.slice(0, stop).includes('npm run coc:link'), 'dist must not be rebuilt under the running server');
    const template = readFileSync(new URL('./coc.service.template', import.meta.url), 'utf8');
    assert.ok(template.includes('ExecReload=/bin/kill -USR1 $MAINPID'));
});

test('the Windows service installer builds the addon before registering a build-skipping task', () => {
    const script = readFileSync(new URL('./Manage-CoCService.ps1', import.meta.url), 'utf8');
    const initialBuild = script.indexOf('=== Running initial build ===');
    const ensure = script.indexOf('npm run ensure:native', initialBuild);
    const link = script.indexOf('npm run coc:link', initialBuild);
    const register = script.indexOf('Register-ScheduledTask', initialBuild);

    assert.notEqual(initialBuild, -1, 'Manage-CoCService.ps1 must have an initial build');
    assert.notEqual(ensure, -1, 'the initial build must build or verify the mandatory addon');
    assert.notEqual(link, -1, 'the initial build must link the CoC packages');
    assert.notEqual(register, -1, 'the installer must register the scheduled task');
    assert.ok(ensure < link, 'the addon must be ready before coc:link');
    assert.ok(link < register, 'the complete build must finish before task registration');
});

test('the root package exposes the ensure:native passthrough the loops call', () => {
    const root = JSON.parse(readFileSync(new URL('../package.json', import.meta.url), 'utf8'));
    assert.equal(root.scripts['ensure:native'], 'npm run ensure:native -w packages/coc-native');
});

test('coc:link builds coc-native before packages that import it', () => {
    const root = JSON.parse(readFileSync(new URL('../package.json', import.meta.url), 'utf8'));
    const link = root.scripts['coc:link'];
    const native = link.indexOf('coc-native && npm run build');
    assert.notEqual(native, -1, 'coc:link must build the coc-native TypeScript package');

    // Every linked package that depends on coc-native compiles against its
    // dist, so it must come after. coc-core started importing coc-native in
    // #2051 and the serve loop failed with TS2305 until coc-native was built.
    const steps = [...link.matchAll(/cd (?:packages\/|\.\.\/)([\w-]+) && npm run build/g)].map(m => m[1]);
    for (const name of steps) {
        if (name === 'coc-native') continue;
        const pkg = JSON.parse(readFileSync(new URL(`../packages/${name}/package.json`, import.meta.url), 'utf8'));
        const deps = { ...pkg.dependencies, ...pkg.devDependencies, ...pkg.peerDependencies };
        if (!deps['@plusplusoneplusplus/coc-native']) continue;
        assert.ok(steps.indexOf('coc-native') < steps.indexOf(name),
            `coc-native dist must exist before ${name} compiles against it`);
    }
});

// The invariant `build-native.mjs` documents in its header: the TypeScript
// build compiles the committed `native-bindings.ts` and must never need cargo.
// Hooking the addon into `build` would put a Rust toolchain on the critical
// path of every `npm run build:packages`.
test('the coc-native TypeScript build stays free of the Rust toolchain', () => {
    const pkg = JSON.parse(readFileSync(new URL('../packages/coc-native/package.json', import.meta.url), 'utf8'));
    assert.equal(pkg.scripts.build, 'tsc');
    assert.equal(pkg.scripts['ensure:native'], 'node scripts/ensure-native.mjs');
});

// The auth SDK and the messaging SDK (Teams, WhatsApp) live in their own repos
// (auth-sdk, messaging-sdk), with their N-API bindings, and arrive as
// submodules under sdks/. Their own CI tests them. CoC links both sets of
// bindings into a separate addon (sdks/addon/, coc-native-sdks.<triple>.node)
// that builds and caches apart from the main addon.
test('native SDKs are submodules linked into their own addon, tested in their own repos', () => {
    const modules = readFileSync(new URL('../.gitmodules', import.meta.url), 'utf8');
    for (const repo of ['auth-sdk', 'messaging-sdk', 'skiff']) {
        assert.ok(modules.includes(`path = packages/coc-native/sdks/${repo}\n`), `${repo} submodule path`);
        assert.ok(modules.includes(`url = https://github.com/plusplusoneplusplus/${repo}.git`), `${repo} submodule url`);
    }
    for (const old of ['teams-sdk', 'whatsapp-sdk']) {
        assert.ok(!modules.includes(`sdks/${old}`), `${old} merged into messaging-sdk`);
    }
    const rustRoot = new URL('../packages/coc-native/rust/', import.meta.url);
    for (const gone of ['auth', 'teams', 'whatsapp', 'messaging-connector', 'skiff']) {
        assert.equal(existsSync(new URL(`${gone}/Cargo.toml`, rustRoot)), false, `${gone} moved to its own repo`);
    }
    const workspace = readFileSync(new URL('Cargo.toml', rustRoot), 'utf8');
    assert.match(workspace, /^members = \["api", "api-core", "base", "core", "lsp", "mock-onedrive", "napi", "server"\]$/m);
    assert.match(workspace, /^\[patch\."https:\/\/github\.com\/plusplusoneplusplus\/auth-sdk"\]\r?\nauth = \{ path = "\.\.\/sdks\/auth-sdk" \}$/m, 'teams uses the auth-sdk submodule too');
    const mainAddon = readFileSync(new URL('napi/Cargo.toml', rustRoot), 'utf8');
    assert.doesNotMatch(mainAddon, /sdks\/|^(auth|teams|whatsapp|messaging-connector) = /m);
    const mainLock = readFileSync(new URL('Cargo.lock', rustRoot), 'utf8');
    assert.doesNotMatch(mainLock, /^name = "(auth-node|messaging-node)"$/m);
    const front = readFileSync(new URL('server/Cargo.toml', rustRoot), 'utf8');
    assert.match(front, /^auth = \{ path = "\.\.\/\.\.\/sdks\/auth-sdk", default-features = false \}$/m, 'only coc-server links auth, from the submodule');
    assert.match(front, /^whatsapp = \{ path = "\.\.\/\.\.\/sdks\/messaging-sdk\/crates\/whatsapp" \}$/m, 'only coc-server links WhatsApp, from the submodule');

    const addonRoot = new URL('../packages/coc-native/sdks/addon/', import.meta.url);
    const addon = readFileSync(new URL('Cargo.toml', addonRoot), 'utf8');
    assert.match(addon, /^\[workspace\]$/m, 'its own workspace, apart from rust/');
    assert.match(addon, /^auth-node = \{ path = "\.\.\/auth-sdk\/node" \}$/m);
    assert.match(addon, /^messaging-node = \{ path = "\.\.\/messaging-sdk\/node" \}$/m);
    // messaging-sdk's teams crate pins auth-sdk by git tag; the patch keeps one copy of `auth`.
    assert.match(addon, /^\[patch\."https:\/\/github\.com\/plusplusoneplusplus\/auth-sdk"\]\r?\nauth = \{ path = "\.\.\/auth-sdk" \}$/m);
    const lib = readFileSync(new URL('src/lib.rs', addonRoot), 'utf8');
    assert.match(lib, /auth_node::link/);
    assert.match(lib, /messaging_node::link/);
    const lock = readFileSync(new URL('Cargo.lock', addonRoot), 'utf8');
    assert.match(lock, /^name = "auth"\r?\nversion = "[^"]+"\r?\ndependencies/m, 'auth resolves to the submodule path, not a git source');
    assert.equal((lock.match(/^name = "auth"$/gm) ?? []).length, 1);

    const pkg = JSON.parse(readFileSync(new URL('../packages/coc-native/package.json', import.meta.url), 'utf8'));
    assert.equal(pkg.scripts['build:native:core'], 'node scripts/build-native.mjs');
    assert.equal(pkg.scripts['build:native:sdks'], 'node scripts/build-native-sdks.mjs');
    assert.equal(pkg.scripts['build:native'], 'node scripts/build-native.mjs && node scripts/build-native-sdks.mjs');

    // CI builds each addon only when its own inputs change.
    const native = jobBlock(ci, 'coc-native');
    // Pull requests build the addon alone (coc-server builds beside it); a push to main builds all.
    assert.equal(pkg.scripts['build:native:addon'], 'node scripts/build-native.mjs --addon-only');
    assert.match(native, /run: npm run build:native:\$\{\{ inputs\.warm == true && 'core' \|\| 'addon' \}\} -w packages\/coc-native/);
    assert.match(native, /if: steps\.sdks-cache\.outputs\.cache-hit != 'true'\n\s+run: npm run build:native:sdks -w packages\/coc-native/);
    const caches = stepsOf('coc-native').filter((step) => String(step.uses).startsWith('actions/cache@'));
    const main = caches.find((step) => step.id === 'native-cache');
    const sdks = caches.find((step) => step.id === 'sdks-cache');
    assert.ok(main && sdks);
    // coc-server links the auth and Teams crates (not their N-API bindings).
    for (const sdk of ['auth-sdk', 'messaging-sdk']) {
        assert.ok(main.with.key.includes(`'packages/coc-native/sdks/${sdk}/**'`));
        assert.ok(main.with.key.includes(`'!packages/coc-native/sdks/${sdk}/node/**'`));
    }
    assert.ok(main.with.key.includes(`'packages/coc-native/sdks/connector/**'`), 'coc-server links its request rules');
    // The skiff helper is built and cached with the main binaries, not the SDK addon.
    assert.match(main.with.key, /'packages\/coc-native\/sdks\/skiff\/\*\*'/);
    assert.match(sdks.with.key, /'!packages\/coc-native\/sdks\/skiff\/\*\*'/);
    assert.ok(!main.with.path.split('\n').includes('packages/coc-native/*.node'), 'the main cache never restores a stale SDK addon');
    assert.match(sdks.with.key, /packages\/coc-native\/sdks\/\*\*/);
    assert.doesNotMatch(sdks.with.key, /coc-native\/rust/, 'a change to CoC\'s Rust does not rebuild the SDKs');

    assert.ok(gateResults().needs.includes('native-rust-checks'));
    const checkout = stepsOf('native-rust-checks').find((step) => String(step.uses).startsWith('actions/checkout'));
    assert.equal(checkout.with?.submodules, 'recursive', 'native-rust-checks needs the SDK submodules');
    const job = jobBlock(ci, 'native-rust-checks');
    assert.doesNotMatch(job, /-p (auth|teams|whatsapp|messaging-connector)\b/);
    const release = readFileSync(new URL('../.github/workflows/release.yml', import.meta.url), 'utf8');
    assert.doesNotMatch(jobBlock(release, 'build-native'), /cargo test [^\n]*-p (auth|teams)\b/);
    assert.match(jobBlock(release, 'build-native'), /coc-native-sdks\.\$\{\{ matrix\.triple \}\}\.node/);

    const security = jobBlock(ci, 'dependency-security');
    assert.ok(security.includes('cargo audit --file packages/coc-native/rust/Cargo.lock'));
    assert.ok(security.includes('cargo audit --file packages/coc-native/sdks/addon/Cargo.lock'));
    assert.equal((security.match(/cargo audit --file /g) ?? []).length, 2);
});

test('native lockfile excludes serde_json releases with JSON validation vulnerabilities', () => {
    const lock = readFileSync(new URL('../packages/coc-native/rust/Cargo.lock', import.meta.url), 'utf8');
    const versions = [...lock.matchAll(/^name = "serde_json"\r?\nversion = "([^"\r\n]+)"/gm)];
    assert.ok(versions.length > 0, 'serde_json must be present in the native lockfile');
    for (const [, version] of versions) {
        const [major, minor, patch] = version.split('.').map(Number);
        assert.ok(major > 1 || (major === 1 && (minor > 0 || patch >= 157)),
            `serde_json ${version}: RUSTSEC-2026-0649, RUSTSEC-2026-0650, RUSTSEC-2026-0659`);
    }
});

// Native WhatsApp consumers must be checked on the same target runners as the
// addon. Root test:packages omits these workspaces, so smoke startup alone does
// not exercise migration, ownership or uncertain-delivery regressions.
test('messaging consumer regressions run on all three native platforms', () => {
    const job = jobOf('forge-test');
    assert.equal(job['runs-on'], '${{ matrix.os }}');
    assert.deepEqual(job.strategy.matrix.os, ['ubuntu-latest']);
    assert.deepEqual(jobOf('forge-test-windows').strategy.matrix.os, ['windows-latest']);
    assert.deepEqual(jobOf('forge-test-macos').strategy.matrix.os, ['macos-15']);
    assert.ok(needsOf('forge-test').includes('coc-native-linux'));
    for (const name of ['forge-test', 'forge-test-windows', 'forge-test-macos']) {
        assert.ok(gateResults().needs.includes(name), name);
    }
});

test('messaging consumer builds and tests follow the matching addon and dependencies', () => {
    const steps = stepsOf('forge-test');
    const find = (predicate, label) => {
        const index = steps.findIndex(predicate);
        assert.notEqual(index, -1, `missing step: ${label}`);
        return index;
    };
    const forge = find((step) => /npm run build -w packages\/forge/.test(step.run ?? ''), 'forge build');
    const download = find((step) => step.uses === 'actions/download-artifact@v4', 'addon download');
    const build = find((step) => step.name === 'Build messaging consumers', 'Build messaging consumers');
    assert.equal(steps[download].with.name, 'coc-native-${{ matrix.os }}');
    assert.equal(steps[download].with.path, 'packages/coc-native');
    assert.ok(forge < build && download < build);
    assert.equal(steps[build].run, 'npm run build -w packages/coc-api');
    for (const index of [forge, download, build]) {
        assert.equal(steps[index].if, undefined, 'consumer validation and its prerequisites must run and fail normally on every platform');
        assert.equal(steps[index]['continue-on-error'], undefined);
    }
});

// coc's server suites mock the agent providers, so the `agents` vitest project
// is the only place their regressions show. It needs the addon (Copilot direct
// HTTP, credentials) and runs in forge-test on every OS; coc-test runs only the
// `node` project so the agent suites do not run twice.
test('agent provider tests run on all three platforms after the addon arrives', () => {
    const steps = stepsOf('forge-test');
    const download = steps.findIndex((step) => step.uses === 'actions/download-artifact@v4' || step.uses === './.github/actions/native-artifact');
    const run = steps.findIndex((step) => step.run === 'npm run test:run -- --project agents');
    assert.notEqual(run, -1, 'forge-test must run the agents vitest project');
    assert.equal(steps[run]['working-directory'], 'packages/coc');
    assert.ok(download !== -1 && download < run, 'the suite runs after the addon download');
    assert.equal(steps[run].if, undefined);
    assert.equal(steps[run]['continue-on-error'], undefined);
    for (const step of stepsOf('coc-test')) {
        if (step['working-directory'] === 'packages/coc' && typeof step.run === 'string' && step.run.includes('npm run test:run --')) {
            assert.match(step.run, /--project node/, 'coc-test runs only the node project');
        }
    }
});

test('messaging workflow guard stays in required checks', () => {
    assert.match(jobBlock(ci, 'lint'), /node --test [^\n]*scripts\/native-addon-workflow\.test\.mjs/);
});

// ── Keeping coc-native off the critical path ──────────────────────────────────

const PLATFORM_MATRICES = ["coc-native"];

// GitHub's macOS ARM64 pool runs dry for hours at a time, and a macOS leg that
// never gets a runner cancels coc-native as a whole, skipping every Linux and
// Windows consumer behind it. Main always runs macOS; a pull request only when
// it touches the code macOS-specific breakage lives in.
// Which platforms and suites a run covers is decided by scripts/ci/changes.sh,
// whose decisions scripts/ci/changes.test.mjs pins. Here: every platform matrix
// and the gate actually consume them.
test("pull requests run macOS only when native or desktop code changes", () => {
    const changes = jobOf("changes");
    const run = changes.steps.find((step) => step.id === "platforms").run;
    assert.match(run, /pulls\/\$PR\/files/, "the decision reads the pull request's changed files");
    assert.match(run, /select\(test\("\^\[-\+\]"\)\) else "<<no patch>>" end' > "\$RUNNER_TEMP\/lines"/,
        "it passes the changed lines, marking files without a patch");
    assert.match(run, /bash scripts\/ci\/changes\.sh "\$EVENT" "\$RUNNER_TEMP\/lines" \| tee -a "\$GITHUB_OUTPUT"/);
    for (const output of ["exclude", "docs_only"]) {
        assert.equal(changes.outputs[output], `\${{ steps.platforms.outputs.${output} }}`);
    }
    for (const name of PLATFORM_MATRICES) {
        assert.ok(needsOf(name).includes("changes"), `${name} must wait for the platform choice`);
        assert.equal(jobOf(name).strategy.matrix.exclude, "${{ fromJSON(needs.changes.outputs.exclude) }}",
            `${name} must drop a platform when the platform choice says so`);
    }
    // macOS runs as separate jobs, and so do the Windows coc-test shards,
    // switched by the same choice.
    for (const output of ["macos", "windows", "coc_test_macos", "coc_test_windows"]) {
        assert.equal(changes.outputs[output], `\${{ steps.platforms.outputs.${output} }}`);
    }
    for (const name of ["coc-native-macos", "forge-test-macos", "coc-desktop-test-macos"]) {
        assert.match(jobOf(name).if ?? "", /needs\.(changes\.outputs\.macos == 'true'|coc-native-macos\.result == 'success')/, name);
    }
    assert.equal(gateResults().needs[0], "changes");
});

// Most pull requests never touch the Rust, and rebuilding it took 15-40 minutes
// on the critical path. The binaries are restored from an earlier run with the
// same Rust inputs; actions/cache saves them only once the whole job succeeded.
// A change to the TypeScript wrappers or tests reuses them and reruns only the
// N-API suite; a separate marker skips that too when the whole package passed.
test("coc-native reuses binaries built from the same sources", () => {
    const steps = stepsOf("coc-native");
    const named = (name) => {
        const found = steps.find((step) => step.name === name);
        assert.ok(found, `coc-native has no step named ${name}`);
        return found;
    };
    const binInputs = ["steps.native-key.outputs.rustc", "'packages/coc-native/rust/**'", "'!packages/coc-native/rust/target/**'",
        "'packages/coc-native/sdks/skiff/**'",
        "'packages/coc-native/scripts/**'", "'packages/coc-native/src/native-bindings.ts'", "'packages/coc-native/package.json'",
        "'scripts/stage-native-binaries.mjs'", "runner.os", "runner.arch"];
    const cache = named("Reuse native binaries built from the same sources");
    assert.equal(cache.id, "native-cache");
    assert.equal(cache.uses, "actions/cache@v5");
    for (const input of binInputs) {
        assert.ok(cache.with.key.includes(input), `the native cache key must cover ${input}`);
    }
    for (const input of ["'packages/coc-native/src/**'", "'packages/coc-native/test/**'", "'packages/coc-native/tsconfig.json'", "'packages/coc-native/vitest.config.ts'"]) {
        assert.ok(!cache.with.key.includes(input), `a change to ${input} must not rebuild the Rust`);
    }
    const paths = cache.with.path.trim().split("\n");
    for (const binary of ["coc-native.*.node", "skiff.*.exe", "skiff.darwin-*", "rust/target/debug/skiff"]) {
        assert.ok(paths.includes(`packages/coc-native/${binary}`), `the native cache must hold ${binary}`);
    }

    const tested = named("Look up a passing N-API run on the same sources");
    assert.equal(tested.id, "native-tested");
    assert.equal(tested.uses, "actions/cache/restore@v5");
    assert.equal(tested.with["lookup-only"], true);
    // The tested marker covers every submodule under sdks/, skiff included.
    for (const input of [...binInputs.filter((input) => !input.includes("native-bindings") && !input.includes("sdks/skiff")),
        "'packages/coc-native/sdks/**'", "'packages/coc-native/src/**'", "'packages/coc-native/test/**'",
        "'packages/coc-native/tsconfig.json'", "'packages/coc-native/vitest.config.ts'"]) {
        assert.ok(tested.with.key.includes(input), `the tested marker key must cover ${input}`);
    }

    const miss = "steps.native-cache.outputs.cache-hit != 'true'";
    const sdksMiss = "steps.sdks-cache.outputs.cache-hit != 'true'";
    const untested = `${miss} || steps.native-tested.outputs.cache-hit != 'true'`;
    // The job's own steps (a local action stays one step here, with its `if`).
    const raw = jobOf("coc-native").steps;
    const rawNamed = (name) => raw.find((step) => step.name === name);
    const gated = raw.slice(raw.indexOf(rawNamed("Look up a passing N-API run on the same sources")) + 1, raw.indexOf(rawNamed("Verify both native binaries survived the suite")));
    assert.deepEqual(gated.map((step) => step.name), ["Reuse compiled Rust dependencies", "Cache compiled CoC crates", "Compile through sccache", "Build the debug browser helper", "Install dependencies",
        "Restore dependencies", "Build the addon", "Save coc-server for pull requests", "Build the SDK addon", "Build the Intel WKWebView helper", "Check the generated bindings are current",
        "Run N-API boundary and parity tests"]);
    for (const step of gated) {
        if (step.name === "Reuse compiled Rust dependencies") {
            // Only main saves: pull-request entries are private to the PR and crowd the 10 GB cache.
            assert.equal(step.if, `${miss} || ${sdksMiss}`, "the dependency cache restores only for a Rust build");
            assert.equal(step.uses, "Swatinem/rust-cache@v2");
            assert.deepEqual(step.with.workspaces.trim().split("\n"), ["packages/coc-native/rust", "packages/coc-native/sdks/addon"]);
            assert.equal(step.with["save-if"], "${{ github.ref == 'refs/heads/main' }}");
        } else if (step.name === "Cache compiled CoC crates" || step.name === "Compile through sccache") {
            // CoC's own crates, which rust-cache drops. Like rust-cache, only main writes.
            assert.equal(step.if, `${miss} || ${sdksMiss}`, "the crate cache is set up only for a Rust build");
            if (step.uses) assert.equal(step.uses, "mozilla-actions/sccache-action@v0.0.9");
            else {
                assert.equal(step.env.RW_MODE, "${{ github.ref == 'refs/heads/main' && 'READ_WRITE' || 'READ_ONLY' }}");
                for (const line of ["SCCACHE_GHA_ENABLED=true", "SCCACHE_GHA_RW_MODE=$RW_MODE", "RUSTC_WRAPPER=sccache", "SCCACHE_IDLE_TIMEOUT=0"]) {
                    assert.ok(step.run.includes(line), `${line} must reach the build`);
                }
            }
        } else if (step.name === "Install dependencies" || step.name === "Restore dependencies") {
            // Linux builds in the bookworm image and installs its own; macOS and Windows restore main's copy.
            const os = step.name === "Install dependencies" ? "runner.os == 'Linux'" : "runner.os != 'Linux'";
            assert.equal(step.if, `(${miss} || ${sdksMiss} || steps.native-tested.outputs.cache-hit != 'true') && ${os}`,
                "dependencies install whenever either addon builds or the tree is untested");
            if (step.name === "Restore dependencies") assert.equal(step.uses, "./.github/actions/node-deps");
        } else if (step.name === "Run N-API boundary and parity tests") {
            assert.equal(step.if, untested, `${step.name} must run whenever this tree is untested`);
        } else if (step.name === "Build the SDK addon") {
            assert.equal(step.if, sdksMiss, "the SDK addon builds only on its own cache miss");
        } else assert.ok(step.if?.startsWith(miss), `${step.name} must be skipped on a binary cache hit`);
    }
    for (const name of ["Verify both native binaries survived the suite", "Upload the native binaries"]) {
        assert.equal(named(name).if, undefined, `${name} must run on a cache hit too`);
    }

    const save = named("Save the passing N-API run");
    assert.equal(save.uses, "actions/cache/save@v5");
    assert.equal(save.with.key, "${{ steps.native-tested.outputs.cache-primary-key }}");
    assert.equal(save.with.path, tested.with.path);
    assert.ok(steps.indexOf(save) > steps.indexOf(named("Upload the native binaries")), "the marker is saved only after every other step passed");
});

// The Rust lint and crate suites took about 10 of the native build's minutes,
// and every test job waits on coc-native. They run in their own job that
// nothing but the gate waits on, and pull requests run it only when they change
// the Rust sources (scripts/ci/changes.sh).
test("main saves the Rust suites' dependency cache that pull requests restore", () => {
    const checks = jobOf("native-rust-checks").steps.find((step) => step.uses === "Swatinem/rust-cache@v2");
    const warmJob = jobOf("native-rust-warm");
    const warm = warmJob.steps.find((step) => step.uses === "Swatinem/rust-cache@v2");
    assert.equal(warmJob.if, "inputs.warm == true");
    assert.deepEqual(warmJob.strategy.matrix.os.toSorted(), [...jobOf("native-rust-checks").strategy.matrix.os, ...jobOf("native-rust-checks-macos").strategy.matrix.os].sort(), "every OS the suites run on");
    assert.equal(warm.with["shared-key"], checks.with["shared-key"], "the same entry the suites restore");
    assert.equal(warm.with.workspaces, checks.with.workspaces);
    assert.deepEqual(checks.with.workspaces.trim().split("\n"), ["packages/coc-native/rust", "packages/coc-native/sdks/connector"],
        "every workspace native-rust-checks.sh compiles");
    assert.equal(warm.with["lookup-only"], true, "a push only builds when the entry is missing");
    const run = warmJob.steps.find((step) => step.run === "bash scripts/ci/native-rust-checks.sh");
    assert.equal(run.if, `steps.${warm.id}.outputs.cache-hit != 'true'`);
});

// One failing dashboard test must not hide the shard's server results.
test("a coc-test shard runs its server suite after a dashboard failure", () => {
    const steps = jobOf("coc-test").steps;
    const dashboard = steps.find((step) => step.id === "dashboard-tests");
    assert.match(dashboard.run, /npm run test:run/);
    const coverage = steps.find((step) => /npm run coverage/.test(step.run ?? ""));
    assert.equal(coverage.if, "matrix.os == 'ubuntu-latest' && !cancelled() && (success() || steps.dashboard-tests.conclusion == 'failure')");
});

// rust-cache keys on CARGO_* variables, so the job that saves the cache on main
// and the one that restores it on pull requests must build with the same ones.
test("the Rust suites build without debug info, the same way on main and on pull requests", () => {
    assert.deepEqual(jobOf("native-rust-checks").env, { CARGO_PROFILE_DEV_DEBUG: "0" });
    assert.deepEqual(jobOf("native-rust-warm").env, jobOf("native-rust-checks").env);
});

test("the Rust lint and crate suites run beside coc-native, not ahead of it", () => {
    assert.ok(!stepsOf("coc-native").some((step) => /native-rust-checks\.sh/.test(step.run ?? "")), "coc-native must not run the Rust suites");
    assert.ok(stepsOf("native-rust-checks").some((step) => step.run === "bash scripts/ci/native-rust-checks.sh ${{ matrix.part }}"));
    // Linux and Windows run clippy and the suites as two jobs; they compile
    // no crate in common (clippy only checks). macOS runs both in one job.
    assert.deepEqual(jobOf("native-rust-checks").strategy.matrix.part, ["lint", "tests"], "every part runs on Linux and Windows");
    assert.deepEqual(jobOf("native-rust-checks-macos").strategy.matrix.part, [""], "macOS runs every part in one job");
    const waiting = Object.keys(ciWorkflow.jobs).filter((name) => needsOf(name).includes("native-rust-checks"));
    assert.deepEqual(waiting, ["macos-go", "ci"], "only the gates may wait on the Rust suites");
    assert.equal(jobOf("native-rust-checks").if, "inputs.warm != true && needs.changes.outputs.rust_changed == 'true'");
    const rustChecks = jobOf("native-rust-checks").strategy.matrix;
    const macos = jobOf("native-rust-checks-macos");
    assert.deepEqual([...rustChecks.os, ...macos.strategy.matrix.os].sort(), ["coc-native-linux", "coc-native", "coc-native-macos"].flatMap((leg) => jobOf(leg).strategy.matrix.os).sort(), "the suites run on every platform the addon builds on");
    assert.deepEqual(macos.steps, jobOf("native-rust-checks").steps, "the macOS leg runs the same suites");
    assert.deepEqual(macos.env, jobOf("native-rust-checks").env);
    assert.equal(macos.if, `\${{ !cancelled() && needs.macos-go.result == 'success' && ${jobOf("native-rust-checks").if} && needs.changes.outputs.macos == 'true' }}`);
    assert.equal(macos.name, "native-rust-checks-macos (${{ matrix.os }})", "stranded.mjs maps a leg to its job id by name");
    assert.equal(rustChecks.exclude, jobOf("coc-native").strategy.matrix.exclude);
    assert.equal(jobOf("changes").outputs.skippable, "${{ steps.platforms.outputs.skippable }}");
});

// The repository's Actions cache holds 10 GB, and an entry pushed out of it is a
// cold native build on every pull request. Only caches something reads may be
// written: npm's download cache duplicates the node_modules cache, and the
// docker layer cache was never hit.
test("CI writes no cache that nothing restores", () => {
    for (const name of Object.keys(ciWorkflow.jobs)) {
        for (const step of stepsOf(name)) {
            if (/^actions\/setup-node@/.test(step.uses ?? "")) {
                assert.equal(step.with?.cache, undefined, `${name} must not cache npm downloads`);
                assert.equal(step.with?.["package-manager-cache"], false, `${name} must turn off setup-node's automatic npm cache`);
            }
            if (/^docker\/build-push-action@/.test(step.uses ?? "")) {
                assert.equal(step.with?.["cache-to"], undefined, `${name} must not export a docker layer cache`);
            }
        }
    }
});

test("CI builds the addon without the shipping LTO settings", () => {
    assert.deepEqual(jobOf("coc-native").env, { CARGO_PROFILE_RELEASE_LTO: "false", CARGO_PROFILE_RELEASE_CODEGEN_UNITS: "16" });
    const release = readFileSync(new URL("../.github/workflows/release.yml", import.meta.url), "utf8");
    assert.doesNotMatch(release, /CARGO_PROFILE_RELEASE_(LTO|CODEGEN_UNITS)/, "release builds keep the workspace profile");
});

// A docs-only pull request has nothing to build or test. Every job that boots
// the server waits on coc-native, so skipping it there skips them all, and the
// gate accepts those skips only for a docs-only change (or a push to main).
test("docs-only pull requests skip the build and test suites", () => {
    assert.equal(jobOf("coc-native-linux").if, "needs.changes.outputs.docs_only != 'true'");
    assert.equal(jobOf("coc-native").if, "needs.changes.outputs.docs_only != 'true' && needs.changes.outputs.windows == 'true'");
    assert.equal(jobOf("coc-native-macos").if, "${{ !cancelled() && needs.macos-go.result == 'success' && needs.changes.outputs.docs_only != 'true' && needs.changes.outputs.macos == 'true' }}");
    const { env } = gateResults();
    assert.equal(jobOf("ci").if, "always()");
    assert.equal(env.NEEDS, "${{ toJSON(needs) }}");
    assert.equal(env.SKIPS_ALLOWED, "${{ needs.changes.outputs.docs_only == 'true' || needs.changes.outputs.full != 'true' || inputs.warm == true }}");
    assert.equal(env.SKIPPABLE, "${{ needs.changes.outputs.skippable || '[]' }}");
});

/** Runs the gate's script against job results; true when it passes. */
function gatePasses(results, { skipsAllowed = false, skippable = [], stranded = [], replacedAllowed = false } = {}) {
    const needs = Object.fromEntries(Object.entries(results).map(([name, result]) => [name, { result }]));
    const run = spawnSync("bash", ["-e", "-o", "pipefail", "-c", gateResults().run], {
        env: { ...process.env, NEEDS: JSON.stringify(needs), SKIPS_ALLOWED: String(skipsAllowed), REPLACED_ALLOWED: String(replacedAllowed), SKIPPABLE: JSON.stringify(skippable), STRANDED: JSON.stringify(stranded) },
        encoding: "utf8",
    });
    assert.ifError(run.error);
    return run.status === 0;
}

test("the gate fails anything but success, except the skips it was told to allow", { skip: spawnSync("jq", ["--version"]).status !== 0 && "needs jq" }, () => {
    assert.ok(gatePasses({ lint: "success", "coc-test": "success" }));
    for (const result of ["failure", "cancelled", "skipped"]) {
        assert.ok(!gatePasses({ lint: "success", "coc-test": result }), `a ${result} suite must fail the gate`);
    }
    assert.ok(gatePasses({ lint: "success", "coc-test": "skipped" }, { skipsAllowed: true }), "docs-only and push runs skip suites");
    assert.ok(!gatePasses({ "coc-test": "failure" }, { skipsAllowed: true, skippable: ["dependency-security"] }), "allowed skips never excuse a failure");
    assert.ok(gatePasses({ lint: "success", "dependency-security": "skipped" }, { skippable: ["dependency-security"] }));
    assert.ok(!gatePasses({ lint: "success", "dependency-security": "skipped" }), "a job skips only when this pull request leaves it out");
    assert.ok(!gatePasses({ lint: "skipped", "dependency-security": "skipped" }, { skippable: ["dependency-security"] }), "only the jobs named in SKIPPABLE may skip for that reason");
    assert.ok(!gatePasses({ "dependency-security": "failure" }, { skippable: ["dependency-security"] }));
    assert.ok(gatePasses({ lint: "success", "coc-native": "cancelled" }, { stranded: ["coc-native"] }), "a stranded macOS leg does not block a pull request");
    assert.ok(gatePasses({ lint: "success", "coc-native": "failure" }, { stranded: ["coc-native"] }));
    assert.ok(!gatePasses({ lint: "failure", "coc-native": "cancelled" }, { stranded: ["coc-native"] }), "a stranded leg excuses only its own job");
    assert.ok(!gatePasses({ lint: "success", "coc-test": "skipped" }, { stranded: ["coc-native"] }), "a stranded leg never excuses a skipped consumer");
    // On a push to main, a waiting job a newer push replaced is cancelled; the newer run does its work.
    assert.ok(gatePasses({ "coc-native": "success", "coc-native-macos": "cancelled" }, { skipsAllowed: true, replacedAllowed: true }));
    assert.ok(!gatePasses({ "coc-native": "failure", "coc-native-macos": "cancelled" }, { skipsAllowed: true, replacedAllowed: true }), "a replaced job never excuses a failure");
    assert.equal(gateResults().env.REPLACED_ALLOWED, "${{ inputs.warm == true }}", "only pushes to main replace jobs");
});

/** Runs macos-go's check against job results; true when it lets macOS start. */
function macosGoPasses(event, results) {
    const needs = Object.fromEntries(Object.entries(results).map(([name, result]) => [name, { result }]));
    const run = spawnSync("bash", ["-e", "-o", "pipefail", "-c", jobOf("macos-go").steps[0].run], {
        env: { ...process.env, EVENT: event, NEEDS: JSON.stringify(needs) },
        encoding: "utf8",
    });
    assert.ifError(run.error);
    return run.status === 0;
}

/** The jobs that run on macOS alone (the push-only cache warmers run on every OS). */
const MACOS_JOBS = () => Object.keys(ciWorkflow.jobs).filter((name) => {
    const os = [].concat(jobOf(name).strategy?.matrix?.os ?? jobOf(name)["runs-on"]);
    return os.every((runner) => /^macos-\d/.test(runner));
});

// Most macOS runner time on pull requests went to runs whose Linux never
// passed (failed, or cancelled by a newer push). A pull request's macOS jobs
// now wait for macos-go, which passes only once every Linux job did.
test("a pull request's macOS jobs start only after every Linux job passed", { skip: spawnSync("jq", ["--version"]).status !== 0 && "needs jq" }, () => {
    const go = jobOf("macos-go");
    assert.equal(go["runs-on"], "ubuntu-latest");
    const linux = gateResults().needs.filter((name) => name !== "macos-go"
        && [].concat(jobOf(name).strategy?.matrix?.os ?? jobOf(name)["runs-on"]).includes("ubuntu-latest"));
    assert.deepEqual([...needsOf("macos-go")].sort(), linux.sort(), "macos-go waits for every Linux job the gate requires");
    assert.deepEqual(MACOS_JOBS().sort(), ["coc-desktop-test-macos", "coc-native-macos", "coc-server-macos", "coc-test-macos", "forge-test-macos", "native-rust-checks-macos"]);
    for (const name of MACOS_JOBS()) {
        const direct = needsOf(name).includes("macos-go");
        assert.ok(direct || needsOf(name).includes("coc-native-macos"), `${name} must wait for macos-go`);
        // A failed or skipped macos-go skips it. The result is checked by name: a
        // bare condition means success() of every job upstream, so a red Linux
        // job would also skip macOS on a manual run, where macos-go lets it through.
        const upstream = direct ? "macos-go" : "coc-native-macos";
        assert.match(jobOf(name).if, new RegExp(`^\\$\\{\\{ !cancelled\\(\\) && needs\\.${upstream}\\.result == 'success' `), name);
        assert.doesNotMatch(jobOf(name).if, /always\(\)|failure\(\)/, name);
    }
    assert.ok(macosGoPasses("pull_request", { lint: "success", "coc-test": "success", e2e: "skipped" }));
    for (const result of ["failure", "cancelled"]) {
        assert.ok(!macosGoPasses("pull_request", { lint: "success", "coc-test": result }), `a ${result} Linux job holds macOS back`);
    }
    // Main, manual and nightly runs report macOS whatever Linux did.
    for (const event of ["push", "schedule", "workflow_dispatch"]) {
        assert.ok(macosGoPasses(event, { lint: "success", "coc-test": "failure" }), event);
    }
});

// Re-running only the failed jobs re-runs them and every job that needs them.
// macos-go runs (not skips) when a Linux job failed, and fails: it is then a
// failed job itself, and the macOS jobs depend on it, so the re-run starts
// macOS once Linux passes. And as long as macOS did not run, the gate is red.
test("macOS that never ran keeps ci red, also after re-running the failed jobs", { skip: spawnSync("jq", ["--version"]).status !== 0 && "needs jq" }, () => {
    assert.equal(jobOf("macos-go").if, "${{ !cancelled() && needs.changes.outputs.macos == 'true' }}");
    assert.ok(gateResults().needs.includes("macos-go"), "the gate requires macos-go");
    for (const name of MACOS_JOBS()) assert.ok(gateResults().needs.includes(name), `the gate requires ${name}`);
    // Linux red: macos-go failed, macOS skipped.
    const linuxRed = { lint: "success", "coc-test": "failure", "macos-go": "failure", "coc-native-macos": "skipped", "native-rust-checks-macos": "skipped" };
    assert.ok(!gatePasses(linuxRed));
    // A re-run fixed Linux but macOS still did not run (as if macos-go were not re-run).
    const macosNeverRan = { ...linuxRed, "coc-test": "success" };
    assert.ok(!gatePasses(macosNeverRan), "macos-go's failure stays");
    assert.ok(!gatePasses({ ...macosNeverRan, "macos-go": "success" }), "skipped macOS jobs fail the gate");
    assert.ok(gatePasses({ ...macosNeverRan, "macos-go": "success", "coc-native-macos": "success", "native-rust-checks-macos": "success" }));
});

// GitHub's macOS pool sometimes never assigns a runner and cancels the job
// after ~15 minutes. On a pull request that must not block the merge or skip
// the Linux and Windows suites; nightly main still requires macOS.
test("a macOS leg GitHub never found a runner for drops out instead of blocking", () => {
    assert.match(jobOf("coc-test").if, /needs\.build-shared\.result == 'success'/);
    const gate = gateResults();
    assert.equal(jobOf("ci").permissions.actions, "read");
    const find = gate.steps.find((s) => s.id === "stranded");
    assert.equal(find.if, "github.event_name == 'pull_request'", "main and nightly still require macOS");
    assert.match(find.run, /node scripts\/ci\/stranded\.mjs needs/);
    assert.equal(gate.env.STRANDED, "${{ steps.stranded.outputs.jobs || '[]' }}");
});

// Drafts get the fast Linux tier; marking a pull request ready runs the rest.
// Drafts cannot merge, so the gate lets the full-tier jobs skip on them.
const FULL_TIER = ["e2e", "everything-in-rust", "coc-serve-smoke", "coc-serve-smoke-windows", "coc-desktop-test", "coc-desktop-test-windows", "coc-desktop-test-macos", "docker-build-smoke"];

test("draft pull requests skip the full-tier jobs, and marking one ready runs them", () => {
    assert.deepEqual(ciWorkflow.on.pull_request.types, ["opened", "synchronize", "reopened", "ready_for_review"]);
    const changes = jobOf("changes");
    assert.equal(changes.outputs.full, "${{ steps.platforms.outputs.full }}");
    assert.equal(changes.steps.find((step) => step.id === "platforms").env.DRAFT, "${{ github.event.pull_request.draft }}");
    for (const name of FULL_TIER) {
        const gate = addonOf(name);
        const server = gate.replace("coc-native", "coc-server");
        assert.equal(jobOf(name).if, `\${{ !cancelled() && needs.${gate}.result == 'success' && needs.${server}.result == 'success' && inputs.warm != true && needs.changes.outputs.full == 'true' }}`, name);
        assert.ok(needsOf(name).includes("changes"), `${name} must wait for the tier choice`);
    }
    // build-server only feeds the full tier, so it skips drafts with it; it does
    // not wait for coc-native, so it builds beside the Rust addon.
    assert.equal(jobOf("build-server").if, "${{ !cancelled() && inputs.warm != true && needs.changes.outputs.full == 'true' }}");
    assert.deepEqual(needsOf("build-server"), ["changes"]);
    for (const name of Object.keys(ciWorkflow.jobs).filter((name) => !FULL_TIER.includes(name) && name !== "build-server")) {
        assert.doesNotMatch(jobOf(name).if ?? "", /outputs\.full/, `${name} belongs to the fast tier`);
    }
    assert.match(gateResults().env.SKIPS_ALLOWED, /needs\.changes\.outputs\.full != 'true'/);
});

test("a new push to a pull request cancels its superseded run without waiting for it; a rerun of the same commit replaces it; a push to main queues each job on its own, never cancelling a started one", () => {
    assert.deepEqual(ciWorkflow.concurrency, {
        group: "ci-${{ github.event_name }}-${{ github.event_name == 'pull_request' && format('{0}-{1}', github.event.pull_request.number, github.event.pull_request.head.sha) || (inputs.warm == true && format('{0}-warm', github.sha)) || (github.event_name == 'workflow_dispatch' && !inputs.macos && format('{0}-without-macos', github.sha)) || github.sha }}",
        "cancel-in-progress": "${{ github.event_name == 'pull_request' }}",
    });
    // Every job a push to main runs, but the gates (ci, macos-go) and the change list, queues
    // (coc-coverage skips with coc-test)
    // in a group of its own per job and OS, so Linux and Windows no longer wait
    // for the macOS queue; a started job is never cancelled and always saves.
    const pushJobs = Object.entries(ciWorkflow.jobs).filter(([name, job]) =>
        !["changes", "ci", "coc-coverage", "macos-go", "redispatch"].includes(name) && !/inputs\.warm != true|github\.event_name == 'schedule'/.test(job.if ?? ""));
    assert.deepEqual(pushJobs.map(([name]) => name).sort(), ["coc-native", "coc-native-linux", "coc-native-macos", "native-rust-warm", "node-modules-warm", "wsl-distro-warm"]);
    for (const [name, job] of pushJobs) {
        assert.deepEqual(job.concurrency, {
            // The job's id is written out: github.job is empty in a job's concurrency
            // (Dec 25: every warm job on one OS shared ci-main--<os> and cancelled the others).
            group: `\${{ inputs.warm == true && format('ci-main-{0}-{1}', '${name}', matrix.os) || format('ci-run-{0}-{1}-{2}', github.run_id, '${name}', matrix.os) }}`,
            "cancel-in-progress": false,
        }, `${name} queues per job and OS on main, and only within its own run elsewhere`);
        assert.ok(job.strategy?.matrix?.os, `${name} names its OS in the group`);
    }
    const changes = jobOf("changes");
    assert.equal(changes.permissions.actions, "write");
    const cancel = changes.steps.find((step) => step.run?.includes("scripts/ci/cancel-runs.mjs"));
    assert.equal(cancel.if, "github.event_name == 'pull_request'");
    assert.equal(cancel.run, 'node scripts/ci/cancel-runs.mjs "$PR" "$HEAD_REPO" "$RUN_ID"');
    assert.equal(cancel.env.RUN_ID, "${{ github.run_id }}", "only runs older than this one");
    assert.ok(changes.steps.indexOf(cancel) < changes.steps.findIndex((step) => step.id === "platforms"), "cancel first");
    // A skipped required check counts as passed: the gate must run, and fail,
    // in a cancelled run too.
    assert.equal(jobOf("ci").if, "always()");
});

// Pull requests already ran the gate on the merged tree, so a push to main only
// refreshes the native binary cache every pull request restores from (a cache
// saved on a pull request is private to it). The full suite, including the
// macOS coc-test shards and live WKWebView contracts pull requests leave to
// main, runs nightly and on demand.
test("main runs the full suite nightly, and a push only refreshes the native cache", () => {
    const on = ciWorkflow.on;
    // A push to main starts no run of its own: warm-main.yml starts a warm run
    // (inputs.warm) when none is going.
    assert.equal(on.push, undefined);
    assert.deepEqual(on.workflow_dispatch.inputs.warm, {
        description: "Only warm main's caches (warm-main.yml starts these)", type: "boolean", default: false,
    });
    assert.deepEqual(on.pull_request.branches, ["main"]);
    assert.ok(on.schedule?.[0]?.cron, "main needs a nightly run");
    assert.ok("workflow_dispatch" in on);
    for (const [name, job] of Object.entries(ciWorkflow.jobs)) {
        const pushSkipped = /(^|\$\{\{ .*&& )inputs\.warm != true( && | \}\}|$)/.test(job.if ?? "");
        if (["changes", "coc-native", "coc-native-linux", "coc-native-macos", "macos-go", "node-modules-warm", "native-rust-warm", "wsl-distro-warm", "ci", "redispatch"].includes(name)) {
            assert.ok(!pushSkipped, `${name} must run on a warm run on main`);
        } else if (name !== "coc-coverage") {
            const nightlyOnly = / && (github\.event_name == 'schedule'|\(github\.event_name == 'schedule' \|\| github\.event_name == 'workflow_dispatch'\)) \}\}$/.test(job.if ?? "");
            assert.ok(pushSkipped || nightlyOnly, `${name} must skip a push to main and run nightly instead`);
        }
    }
    assert.deepEqual(needsOf("coc-coverage"), ["coc-test"], "coc-coverage skips with coc-test");
});

// A pull request merged on its build alone leaves its CI run queued, holding
// macOS runners. ci-cancel-closed-pr.yml cancels its runs on close.
test("closing a pull request cancels its CI runs", () => {
    const cancel = loadWorkflow("ci-cancel-closed-pr.yml");
    assert.deepEqual(cancel.on, { pull_request: { branches: ["main"], types: ["closed"] } });
    // Joining the group of the last commit's ci.yml run cancels it at once,
    // without waiting for a runner behind the runs it should cancel.
    assert.deepEqual(cancel.concurrency, {
        group: "ci-pull_request-${{ github.event.pull_request.number }}-${{ github.event.pull_request.head.sha }}",
        "cancel-in-progress": true,
    });
    const prGroup = ciWorkflow.concurrency.group
        .replace("${{ github.event_name }}", "pull_request")
        .replace(/\$\{\{ github\.event_name == 'pull_request' && format\('\{0\}-\{1\}', ([^,]+), ([^)]+)\) \|\|.*\}\}$/, "${{ $1 }}-${{ $2 }}");
    assert.equal(prGroup, cancel.concurrency.group, "the close workflow must name ci.yml's pull request group exactly");
    assert.equal(cancel.permissions.actions, "write");
    const step = cancel.jobs.cancel.steps.find((s) => s.run?.includes("scripts/ci/cancel-runs.mjs"));
    assert.equal(step.run, 'node scripts/ci/cancel-runs.mjs "$PR" "$HEAD_REPO"', "every unfinished run, not only older ones");
    assert.ok(!ciWorkflow.on.pull_request.types.includes("closed"), "ci.yml must not run on close");
});

// A new push replaces the pull request's run for the previous commit. ci.yml's
// changes job cancels it only once it gets a runner, so in a full queue the old
// run kept its runners for many minutes. ci-cancel-replaced-pr-run.yml joins
// the old commit's group and cancels it at once, without needing a runner.
test("a push cancels the pull request's run for the commit it replaced, without a runner", () => {
    const cancel = loadWorkflow("ci-cancel-replaced-pr-run.yml");
    assert.deepEqual(cancel.on, { pull_request: { branches: ["main"], types: ["synchronize"] } });
    assert.deepEqual(cancel.concurrency, {
        group: "ci-pull_request-${{ github.event.pull_request.number }}-${{ github.event.before }}",
        "cancel-in-progress": true,
    });
    const prGroup = ciWorkflow.concurrency.group
        .replace("${{ github.event_name }}", "pull_request")
        .replace(/\$\{\{ github\.event_name == 'pull_request' && format\('\{0\}-\{1\}', ([^,]+), ([^)]+)\) \|\|.*\}\}$/, "${{ $1 }}-${{ $2 }}");
    assert.equal(
        prGroup.replace("github.event.pull_request.head.sha", "github.event.before"),
        cancel.concurrency.group,
        "the workflow must name ci.yml's pull request group of the previous head commit exactly",
    );
    assert.ok(ciWorkflow.on.pull_request.types.includes("synchronize"), "ci.yml runs on every push to a pull request");
    assert.deepEqual(Object.keys(cancel.jobs), ["replaced"]);
    assert.equal(cancel.jobs.replaced.if, false, "the job must never take a runner");
    assert.deepEqual(cancel.permissions, {});
});

// A manual run can leave macOS out, to see a commit's Linux and Windows
// results without the five macOS runners. Its checks attach to the commit, so
// its gate must never carry the required check's name: a green `ci` there
// would pass a pull request with the same head commit without macOS.
test("a manual run without macOS names its gate apart from the required ci check", () => {
    assert.deepEqual(ciWorkflow.on.workflow_dispatch.inputs.macos, { description: "Run the macOS legs", type: "boolean", default: true });
    assert.equal(jobOf("changes").steps.find((step) => step.id === "platforms").env.MACOS, "${{ inputs.macos }}");
    const name = jobOf("ci").name;
    assert.equal(name, "${{ github.event_name == 'workflow_dispatch' && !inputs.macos && 'ci-without-macos' || 'ci' }}");
    // GitHub expressions: && and || return an operand, ! negates; inputs.macos is a boolean.
    const evaluate = (event, macos) => (event === "workflow_dispatch" && !macos && "ci-without-macos") || "ci";
    assert.equal(evaluate("workflow_dispatch", false), "ci-without-macos");
    for (const [event, macos] of [["workflow_dispatch", true], ["pull_request", undefined], ["schedule", undefined], ["push", undefined]]) {
        assert.equal(evaluate(event, macos), "ci", event);
    }
    // The macOS jobs it skips are the ones changes.sh lists as skippable then
    // (scripts/ci/changes.test.mjs); nothing else may skip on a manual run.
    // A warm run (inputs.warm) is the old push to main, which skips suites on purpose.
    assert.doesNotMatch(gateResults().env.SKIPS_ALLOWED, /workflow_dispatch|inputs\.macos/);
});

// npm installs the glibc and musl builds of the agent CLIs side by side on
// Linux; every Linux job runs on glibc, so the cached copy leaves the musl ones
// out (~280 MB compressed), and refuses to run on a musl runner.
test("the Linux node_modules copy drops musl-only packages, on glibc runners only", () => {
    const steps = loadAction("node-deps").runs.steps;
    const npmCi = steps.findIndex((step) => step.run === "npm ci");
    const drop = steps.findIndex((step) => step.name === "Drop musl-only packages");
    const save = steps.findIndex((step) => /^actions\/cache\/save@/.test(step.uses ?? ""));
    assert.ok(npmCi >= 0 && npmCi < drop && drop < save, "drop the musl packages after npm ci and before saving");
    assert.equal(steps[drop].if, "steps.cache.outputs.cache-hit != 'true' && runner.os == 'Linux'");
    assert.match(steps[drop].run, /ld-musl-[\s\S]*exit 1/);
    assert.match(steps.find((step) => step.id === "cache").with.key, /'Linux' && 'glibc-'/);
});

// coc-server (one 172k-line crate) compiled after the addon in coc-native, so
// every test job waited for the sum (Windows, Dec 25: 4-12 minutes of addon,
// then 17 of coc-server). It builds in its own job per OS, beside coc-native;
// a push to main still builds both in coc-native and saves coc-server's binary
// under the key this job restores.
test("coc-server builds beside coc-native on every OS, and every server-booting job waits for both", () => {
    for (const leg of ["coc-server-linux", "coc-server-macos"]) {
        assert.deepEqual(jobOf(leg).steps, jobOf("coc-server").steps, leg);
        assert.deepEqual(jobOf(leg).env, jobOf("coc-native").env, leg);
        assert.ok(gateResults().needs.includes(leg), `the gate requires ${leg}`);
    }
    assert.ok(gateResults().needs.includes("coc-server"));
    assert.equal(jobOf("coc-server-linux").container.image, jobOf("coc-native-linux").container.image);
    assert.deepEqual(jobOf("coc-server-linux").strategy.matrix, jobOf("coc-native-linux").strategy.matrix);
    assert.deepEqual(needsOf("coc-server-macos"), needsOf("coc-native-macos"));
    for (const name of ["coc-server", "coc-server-linux", "coc-server-macos"]) {
        assert.match(jobOf(name).if, /inputs\.warm != true/, `${name} leaves a push to coc-native`);
        assert.ok(!needsOf(name).some((n) => n.startsWith("coc-native")), `${name} runs beside the addon, not after it`);
    }
    const native = stepsOf("coc-native");
    const save = native.find((step) => step.name === "Save coc-server for pull requests");
    assert.equal(save.if, "steps.native-cache.outputs.cache-hit != 'true' && inputs.warm == true");
    const steps = stepsOf("coc-server");
    const restore = steps.find((step) => step.id === "server-cache");
    assert.equal(restore.with.key, save.with.key, "pull requests restore what main's push saved");
    assert.equal(restore.with.path, save.with.path);
    assert.equal(restore.with.key.split("}}-").at(-1), native.find((step) => step.id === "native-cache").with.key.split("}}-").at(-1),
        "the same sources as the addon's binary cache");
    const deps = steps.find((step) => step.uses === "Swatinem/rust-cache@v2");
    assert.equal(deps.with["shared-key"], native.find((step) => step.uses === "Swatinem/rust-cache@v2").with["shared-key"]);
    assert.equal(deps.with["save-if"], false, "coc-native's push build saves the dependencies of both");
    const build = steps.find((step) => step.name === "Build coc-server and the symbols language server");
    assert.match(build.run, /CARGO_BUILD_TARGET=\$\(rustc -vV \| sed -n 's\/\^host: \/\/p'\)/, "the host triple, where napi's build put the dependencies");
    assert.match(build.run, /npm run build:coc-server -w packages\/coc-native/);
    // The N-API suite's real-coc-server file runs here, and only here.
    const own = steps.find((step) => step.name === "Run the coc-server tests");
    assert.equal(own.run, "npm run test:run -w packages/coc-native -- test/internal-channel.test.ts");
    assert.equal(native.find((step) => step.name === "Run N-API boundary and parity tests").run,
        "npm run test:run -w packages/coc-native -- --exclude test/internal-channel.test.ts");
    for (const name of BOOTS_THE_SERVER) {
        const server = addonOf(name).replace("coc-native", "coc-server");
        assert.ok(needsOf(name).includes(server), `${name} must wait for ${server}`);
        assert.ok(jobOf(name).if.includes(`needs.${server}.result == 'success'`), `${name} must run only once ${server} succeeded`);
    }
});

// A push to main used to start a run whose waiting jobs a newer push replaced,
// which GitHub shows as a cancelled run: a red mark on a commit nothing was
// wrong with. Now one warm run goes at a time and starts the next itself.
test("a push to main starts a warm run only when none is going, and a warm run starts the next one when main moved on", () => {
    const warm = loadWorkflow("warm-main.yml");
    assert.deepEqual(warm.on, { push: { branches: ["main"] } });
    assert.equal(warm.concurrency, undefined, "a replaced waiting run would show as cancelled again");
    assert.equal(warm.permissions.actions, "write");
    assert.ok(warm.jobs.start.steps.some((step) => step.run === "node scripts/ci/warm-main.mjs start"));
    assert.equal(ciWorkflow["run-name"], "${{ inputs.warm == true && format('Warm main caches ({0})', github.sha) || '' }}",
        "warm-main.mjs finds warm runs by this title; other runs keep GitHub's own");
    const redispatch = jobOf("redispatch");
    assert.deepEqual(redispatch.needs, ["ci"]);
    assert.equal(redispatch.if, "${{ always() && inputs.warm == true }}", "also after a failed or cancelled warm run");
    assert.equal(redispatch.permissions.actions, "write");
    assert.ok(redispatch.steps.some((step) => step.run === 'node scripts/ci/warm-main.mjs next "$GITHUB_SHA"'));
    // The gate still fails a warm run that failed: only replaced waiting jobs pass.
    assert.equal(gateResults().env.REPLACED_ALLOWED, "${{ inputs.warm == true }}");
});

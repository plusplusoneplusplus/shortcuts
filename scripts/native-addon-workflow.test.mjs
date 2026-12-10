import assert from "node:assert/strict";
import { existsSync, readFileSync } from "node:fs";
import test from "node:test";

const ci = readFileSync(new URL("../.github/workflows/ci.yml", import.meta.url), "utf8");

/** A top-level job's body, from its `  <name>:` line to the next job's. */
function jobBlock(workflow, name) {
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
// coccontainer counts too: its agent and messaging stores open SQLite through
// the addon, so its server dies at startup without the binary.
const BOOTS_THE_SERVER = ["coc-test", "e2e", "coc-serve-smoke", "coccontainer-serve-smoke", "docker-build-smoke", "coc-desktop-test"];

test("every job that boots the coc server supplies the addon", () => {
    for (const name of BOOTS_THE_SERVER) {
        const job = jobBlock(ci, name);
        assert.match(job, /^    needs: \[coc-native[,\]]/m, `${name} must wait for the coc-native build`);
        assert.match(job, /name: coc-native-/, `${name} must download the coc-native artifact`);
        assert.doesNotMatch(job, /COC_NATIVE[=:] ?'?0'?/, `${name} cannot disable the addon — the COC_NATIVE=0 opt-out is gone`);
    }
});

// `build:native` produces two artifacts: the dlopen'd addon and the spawned
// `coc-symbols-lsp` stdio server. Once the HTTP symbol-index lane was removed,
// that server became the only thing answering C-family navigation — so an
// upload that carries just *.node leaves the e2e suite peeking at an index
// nobody built, and the resolver calls it "not built for this platform".
// release.yml already ships both; this is the same invariant for CI.
test("the coc-native artifact carries the symbols language server too", () => {
    const job = jobBlock(ci, "coc-native");
    assert.match(job, /path: \|\n\s+packages\/coc-native\/\*\.node\n\s+packages\/coc-native\/coc-symbols-lsp\.\*/,
        "the upload must list the symbols server beside the addon");
});

// `if-no-files-found: error` only fires when every pattern misses, so an upload
// listing two binaries stays green having shipped one. That is not theoretical:
// the coc-native suite runs the real `buildSymbolsLsp` against this directory,
// and a version of it removed the server afterwards — the artifact uploaded
// fine and the e2e suite failed four jobs later on a peek that never opened.
// The check belongs between the suite and the upload, or it proves nothing.
test("the coc-native job verifies both binaries after the suite and before the upload", () => {
    const job = jobBlock(ci, "coc-native");
    const tests = job.indexOf("npm run test:run -w packages/coc-native");
    const verify = job.indexOf("ls packages/coc-native/coc-symbols-lsp.*");
    const upload = job.indexOf("uses: actions/upload-artifact@v4");
    assert.notEqual(verify, -1, "coc-native must verify the symbols server exists");
    assert.match(job, /ls packages\/coc-native\/\*\.node/, "coc-native must verify the addon exists");
    assert.ok(tests < verify, "the verification must run after the suite that can delete a binary");
    assert.ok(verify < upload, "the verification must run before the upload");
});

// Artifact download does not preserve the executable bit. The addon is loaded
// with dlopen and does not need one; this binary is spawned, and without the
// chmod it fails at exec with EACCES — which the host reports as a server that
// would not start, a long way from the packaging step that caused it.
test("every job that spawns the symbols language server restores its executable bit", () => {
    for (const name of ["e2e"]) {
        const job = jobBlock(ci, name);
        const download = job.indexOf("name: coc-native-");
        const chmod = job.indexOf("chmod +x packages/coc-native/coc-symbols-lsp");
        assert.notEqual(chmod, -1, `${name} must chmod +x the symbols language server`);
        assert.ok(download < chmod, `${name} must download the artifact before the chmod`);
    }
});

// The WKWebView helper is macOS-only and spawned. CI lints and tests the crate,
// builds the debug binary the real-helper suite spawns, ships both darwin
// arches, and runs the real-WKWebView e2e with the helper made executable again.
test("macOS CI builds, tests and runs the real WKWebView helper", () => {
    const native = jobBlock(ci, "coc-native");
    for (const command of ["cargo clippy --locked", "cargo test --locked", "cargo build --locked"]) {
        assert.match(native, new RegExp(`${command} --manifest-path packages/coc-native/rust/Cargo.toml -p skiff`),
            `coc-native must run ${command} for skiff`);
    }
    const debugBuild = native.indexOf("-p skiff\n");
    assert.ok(debugBuild >= 0 && debugBuild < native.indexOf("npm run test:run -w packages/coc-native"),
        "the debug helper must exist before the real-helper suite");
    assert.match(native, /CARGO_BUILD_TARGET=x86_64-apple-darwin node scripts\/build-wkwebview\.mjs/);
    for (const arch of ["arm64", "x64"]) {
        const verify = native.indexOf(`test -f packages/coc-native/skiff.darwin-${arch}`);
        assert.ok(verify > native.indexOf("npm run test:run -w packages/coc-native")
            && verify < native.indexOf("uses: actions/upload-artifact@v4"), `the ${arch} helper must be verified before upload`);
    }
    assert.match(native, /packages\/coc-native\/skiff\.darwin-\*/);
    const desktop = jobBlock(ci, "coc-desktop-test");
    const chmod = desktop.indexOf("chmod +x packages/coc-native/skiff.darwin-*");
    assert.ok(chmod > desktop.indexOf("name: coc-native-") && chmod < desktop.indexOf("npm run test:run"),
        "coc-desktop-test must restore the helper's executable bit before the tests");
    assert.match(desktop, /if: matrix\.os != 'ubuntu-latest' && \(runner\.os != 'macOS' \|\| github\.event_name != 'pull_request'\)\n.*browser-engines\.e2e\.test\.ts.*browser-control-workflow\.e2e\.test\.ts.*browser-annotation-capture-wkwebview\.e2e\.test\.ts.*wkwebview-approval\.e2e\.test\.ts.*wkwebview-window\.e2e\.test\.ts/);
    assert.match(desktop, /if: runner\.os == 'macOS' && github\.event_name != 'pull_request'\n\s+run: npm run test:run -- test\/e2e\/browser-frame-control\.e2e\.test\.ts\n(?:.*\n){2}\s+COC_DESKTOP_E2E: '1'\n\s+COC_BROWSER_FRAME_ENGINES: wkwebview\n/,
        "macOS CI must run the frame-control e2e on the real WKWebView helper");
});

test("the cross-platform coc suite uses its matching addon", () => {
    const job = jobBlock(ci, "coc-test");
    assert.match(job, /name: coc-native-\$\{\{ matrix\.os \}\}/);
});

test("macOS CI builds and consumes native artifacts on the same pinned ARM64 runner", () => {
    for (const name of ["coc-native", "forge-test", "coc-test", "coc-desktop-test"]) {
        const job = jobBlock(ci, name);
        const runners = new Set(job.match(/\bmacos-[\w-]+/g));
        assert.deepEqual(runners, new Set(["macos-15"]),
            `${name} must use the ARM64 pool and match the native artifact's architecture`);
        assert.match(job, /^    runs-on: \$\{\{ matrix\.os \}\}$/m);
        assert.match(job, /name: coc-native-\$\{\{ matrix\.os \}\}/);
    }
});

// One key format for every job: an OS-only key restores another
// architecture's native npm dependencies, and two formats store the same
// node_modules twice in a cache budget the Rust caches already strain.
test("every node_modules cache is keyed by OS and architecture", () => {
    const keys = [...ci.matchAll(/^ +key: (.*-node-modules-.*)$/gm)].map(match => match[1]);
    assert.ok(keys.length >= 8, `expected the node_modules caches, found ${keys.length}`);
    for (const key of keys) {
        assert.equal(key, "${{ runner.os }}-${{ runner.arch }}-node-modules-${{ hashFiles('package-lock.json') }}");
    }
});

test("the Rust target cache is saved from main only", () => {
    const step = jobBlock(ci, "coc-native").split("- name: ").find(block => block.startsWith("Cache Rust build"));
    assert.ok(step, "coc-native caches its Rust build");
    assert.match(step, /uses: Swatinem\/rust-cache@v2/);
    assert.match(step, /^ {10}save-if: \$\{\{ github\.ref == 'refs\/heads\/main' \}\}$/m);
});

test("desktop browser control builds its server contracts and runs the live relay workflow on every platform", () => {
    const job = jobBlock(ci, "coc-desktop-test");
    const server = job.indexOf("npm run build -w packages/coc");
    const desktop = job.indexOf("working-directory: packages/coc-desktop");
    assert.ok(server >= 0 && server < desktop, "server/client contracts and SPA artifacts must exist before desktop fixtures");
    for (const name of ["browser-control-page", "browser-control-relay", "browser-control-workflow"]) {
        assert.equal(job.split(`test/e2e/${name}.e2e.test.ts`).length - 1, 2,
            `${name} must run in both the headless Linux and native macOS/Windows selectors`);
    }
    assert.match(job, /os: \[ubuntu-latest, macos-15, windows-latest\]/);
});

// The only CI check that launches the real desktop app against its forked
// server; the delayed-readiness seam proves Desktop waits past 30s. It needs
// the addon (the server dies without it), the built server/SPA and desktop
// dist, an explicit opt-in (plain `test:run` must never launch Electron),
// a bounded step, and its sandbox uploaded when it fails.
test("Windows desktop CI launches the real app against a late-ready forked server", () => {
    const job = jobBlock(ci, "coc-desktop-test");
    const step = job.slice(job.indexOf("- name: Run desktop startup smoke"));
    assert.ok(job.includes("- name: Run desktop startup smoke"), "coc-desktop-test must run the startup smoke");
    const smoke = step.slice(0, step.indexOf("\n      - name:", 1));
    assert.match(smoke, /if: matrix\.os == 'windows-latest'/);
    assert.match(smoke, /timeout-minutes: \d+/);
    assert.match(smoke, /run: npm run test:run -- test\/e2e\/desktop-startup\.e2e\.test\.ts/);
    assert.match(smoke, /COC_DESKTOP_STARTUP_SMOKE: '1'/);
    assert.match(smoke, /COC_DESKTOP_STARTUP_SMOKE_DIR: \$\{\{ runner\.temp \}\}\/coc-desktop-startup-smoke/);
    for (const prerequisite of ["name: coc-native-${{ matrix.os }}", "npm run build -w packages/coc", "- name: Build coc-desktop package"]) {
        const at = job.indexOf(prerequisite);
        assert.ok(at >= 0 && at < job.indexOf("- name: Run desktop startup smoke"), `${prerequisite} must precede the startup smoke`);
    }
    const upload = step.slice(step.indexOf("- name: Upload desktop startup smoke diagnostics"));
    assert.match(upload, /if: failure\(\) && matrix\.os == 'windows-latest'/);
    assert.match(upload, /path: \$\{\{ runner\.temp \}\}\/coc-desktop-startup-smoke\//);
    const spec = readFileSync(new URL("../packages/coc-desktop/test/e2e/desktop-startup.e2e.test.ts", import.meta.url), "utf8");
    assert.match(spec, /const skip = process\.env\.COC_DESKTOP_STARTUP_SMOKE !== '1';/);
    assert.match(spec, /const DELAY_MS = (\d+)_000;/);
    const delay = Number(spec.match(/const DELAY_MS = (\d+)_000;/)[1]);
    assert.ok(delay > 30 && delay < 120, "the readiness delay must sit between 30s and the 120s allowance");
});

// coc-agent-sdk and forge compile against @plusplusoneplusplus/coc-native, and
// its dist/ is generated, not committed — so a job that runs `tsc` over either
// before building the addon package fails with TS2307 rather than a test
// failure. Ordering, not just presence, is what the build depends on.
//
// Only the jobs that still name both steps are in this list. coc-test unpacks
// the tarball build-shared produced; build-shared and e2e both delegate the
// ordering to a prebuild.mjs (forge's and packages/coc's), whose
// REQUIRED_BUILD_WORKSPACES order prebuild.test.ts checks against the real
// package.json dependency edges. scripts/shared-build-workflow.test.mjs pins
// that those jobs really do go through prebuild.
const BUILDS_THE_SDK = ["forge-test"];

test("every job that builds coc-agent-sdk builds the addon package first", () => {
    for (const name of BUILDS_THE_SDK) {
        const job = jobBlock(ci, name);
        const native = job.indexOf("- name: Build coc-native package");
        const sdk = job.indexOf("- name: Build coc-agent-sdk package");
        assert.notEqual(native, -1, `${name} must build the coc-native package`);
        assert.notEqual(sdk, -1, `${name} must build the coc-agent-sdk package`);
        assert.ok(native < sdk, `${name} must build coc-native before coc-agent-sdk`);
    }
});

// The forge suite reads git through the addon, and it has no
// JavaScript lane — without the binary every git test throws
// NativeAddonLoadError instead of running.
const READS_GIT_NATIVELY = ["forge-test"];

test("the suites that read git natively download the addon", () => {
    for (const name of READS_GIT_NATIVELY) {
        const job = jobBlock(ci, name);
        assert.match(job, /^    needs: \[coc-native, changes\]$/m, `${name} must wait for the coc-native build`);
        assert.match(job, /name: coc-native-\$\{\{ matrix\.os \}\}/, `${name} must download its platform addon`);
    }
});

// The addon spawns processes, so Rust std records a GLIBC_2.39 dependency on it
// when it is built against the runner's glibc — and the server image is older
// than that, which is a "version `GLIBC_2.39' not found" at startup rather than
// a test failure. The linux binary has to be built against the image's own
// glibc, in both workflows, or the one we ship cannot load it.
test('the linux addon is built against the glibc the image ships', () => {
    const release = readFileSync(new URL('../.github/workflows/release.yml', import.meta.url), 'utf8');
    for (const [name, workflow, job] of [
        ['ci.yml', ci, 'coc-native'],
        ['release.yml', release, 'build-native'],
    ]) {
        const block = jobBlock(workflow, job);
        assert.match(block, /^    container: \$\{\{ matrix\.container \}\}$/m,
            `${name}: ${job} must honour a per-entry container`);
        const linux = block.split('\n').filter(line => /container: node:\d+-bookworm/.test(line));
        assert.ok(linux.length > 0, `${name}: the linux entry must build in a bookworm container`);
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
    const job = jobBlock(ci, 'coc-native');
    assert.match(job, /container: \$\{\{ matrix\.container \}\}/);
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
    const native = link.indexOf('cd packages/coc-native && npm run build');
    const sdk = link.indexOf('cd ../coc-agent-sdk && npm run build');

    assert.notEqual(native, -1, 'coc:link must build the coc-native TypeScript package');
    assert.notEqual(sdk, -1, 'coc:link must build coc-agent-sdk');
    assert.ok(native < sdk, 'coc-native dist must exist before coc-agent-sdk compiles against it');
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

test('Teams SDK feature coverage is required by the aggregate CI gate', () => {
    const gate = jobBlock(ci, 'ci');
    assert.match(gate, /^    needs: \[[^\n]*\bcoc-native\b/m);
    assert.match(gate, /\[coc-native\]="\$\{\{ needs\.coc-native\.result \}\}"/);
    assert.doesNotMatch(ci, /^  teams:|needs\.teams\.result/m);
    const sdk = jobBlock(ci, 'coc-native');
    assert.match(sdk, /^        os: \[ubuntu-latest, macos-15, windows-latest\]$/m, 'native CI must test Teams SDK on every platform');
    assert.match(sdk, /workspaces: packages\/coc-native\/rust/);
    assert.ok(sdk.includes('cargo clippy --locked --manifest-path packages/coc-native/rust/Cargo.toml -p teams --all-targets --all-features -- -D warnings'));
    for (const features of ['', '--no-default-features', '--no-default-features --features cli', '--no-default-features --features graph']) {
        assert.ok(sdk.includes(`cargo test --locked --manifest-path packages/coc-native/rust/Cargo.toml -p teams${features ? ` ${features}` : '\n'}`));
    }
});

test('Teams SDK keeps IC3 and MCP unconditional with Graph default', () => {
    const sdk = readFileSync(new URL('../packages/coc-native/rust/teams/Cargo.toml', import.meta.url), 'utf8');
    const defaults = sdk.match(/^default = \[([^\]]*)\]$/m);
    assert.ok(defaults, 'Teams SDK must declare its default features');
    assert.deepEqual([...defaults[1].matchAll(/"([^"]+)"/g)].map(match => match[1]).sort(),
        ['cli', 'graph']);
    assert.doesNotMatch(sdk, /experimental-ic3/);
    assert.match(sdk, /clap = \{ version = "4", optional = true \}/);
    assert.doesNotMatch(sdk, /^mcp =/m);
    const root = new URL('../packages/coc-native/rust/teams/', import.meta.url);
    const capabilities = readFileSync(new URL('src/capabilities.rs', root), 'utf8');
    assert.match(capabilities, /Backend::Ic3 => true/);
    assert.match(capabilities, /Backend::Mcp => true/);
    const lib = readFileSync(new URL('src/lib.rs', root), 'utf8');
    assert.match(lib, /^pub mod ic3;$/m);
    assert.match(lib, /^pub mod notifications;$/m);
    assert.match(lib, /^pub mod mcp;$/m);
    assert.doesNotMatch(lib, /experimental-ic3/);
    assert.doesNotMatch(lib, /cfg\(feature = "mcp"\)/);
});

test('Teams CLI is an installable native workspace project covered by CI and release', () => {
    const root = new URL('../packages/coc-native/rust/', import.meta.url);
    const workspace = readFileSync(new URL('Cargo.toml', root), 'utf8');
    const cli = readFileSync(new URL('teams/Cargo.toml', root), 'utf8');
    assert.match(workspace, /^members = \[.*"teams"/m);
    assert.match(cli, /\[\[bin\]\]\r?\nname = "teams"\r?\npath = "src\/bin\/teams\/main.rs"/);
    assert.match(cli, /required-features = \["cli"\]/);
    assert.match(cli, /cli = \["dep:clap", "tokio\/signal"\]/);
    assert.doesNotMatch(cli, /name = "read_chats"/);
    assert.equal(existsSync(new URL('teams/examples/read_chats.rs', root)), false);
    assert.match(readFileSync(new URL('Cargo.lock', root), 'utf8'), /^name = "teams"$/m);
    const job = jobBlock(ci, 'coc-native');
    assert.ok(job.includes('cargo clippy --locked --manifest-path packages/coc-native/rust/Cargo.toml -p teams --all-targets --all-features -- -D warnings'));
    for (const features of ['', '--no-default-features --features cli']) {
        assert.ok(job.includes(`cargo test --locked --manifest-path packages/coc-native/rust/Cargo.toml -p teams${features ? ` ${features}` : '\n'}`));
    }
    const release = readFileSync(new URL('../.github/workflows/release.yml', import.meta.url), 'utf8');
    assert.match(jobBlock(release, 'build-native'), /cargo test [^\n]*-p teams\b/);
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

test('Teams SDK shares the native workspace, lockfile, and release validation', () => {
    const rustRoot = new URL('../packages/coc-native/rust/', import.meta.url);
    const workspace = readFileSync(new URL('Cargo.toml', rustRoot), 'utf8');
    const sdk = readFileSync(new URL('teams/Cargo.toml', rustRoot), 'utf8');
    const addon = readFileSync(new URL('napi/Cargo.toml', rustRoot), 'utf8');
    const lock = readFileSync(new URL('Cargo.lock', rustRoot), 'utf8');
    assert.match(workspace, /^members = \[.*"teams"/m);
    assert.doesNotMatch(sdk, /^\[workspace\]/m);
    assert.match(addon, /^teams = \{ path = "\.\.\/teams"/m);
    assert.match(lock, /^name = "teams"$/m);
    assert.equal(existsSync(new URL('teams/Cargo.lock', rustRoot)), false);
    assert.equal(existsSync(new URL('../packages/teams', import.meta.url)), false);

    const security = jobBlock(ci, 'dependency-security');
    assert.ok(security.includes('cargo audit --file packages/coc-native/rust/Cargo.lock'));
    assert.equal((security.match(/cargo audit --file /g) ?? []).length, 1);
    const release = readFileSync(new URL('../.github/workflows/release.yml', import.meta.url), 'utf8');
    assert.match(jobBlock(release, 'build-native'),
        /cargo test --locked --manifest-path packages\/coc-native\/rust\/Cargo\.toml[^\n]* -p teams\b/);
});

// Native WhatsApp consumers must be checked on the same target runners as the
// addon. Root test:packages omits these workspaces, so smoke startup alone does
// not exercise migration, ownership or uncertain-delivery regressions.
test('messaging consumer regressions run on all three native platforms', () => {
    const job = jobBlock(ci, 'forge-test');
    assert.match(job, /runs-on: \$\{\{ matrix\.os \}\}/);
    assert.match(job, /os: \[ubuntu-latest, macos-15, windows-latest\]/);
    assert.match(job, /needs: \[coc-native, changes\]/);
    const gate = jobBlock(ci, 'ci');
    assert.match(gate, /needs: \[[^\n]*\bforge-test\b/);
    assert.ok(gate.includes('[forge-test]="${{ needs.forge-test.result }}"'));
});

test('messaging consumer builds and tests follow the matching addon and dependencies', () => {
    const job = jobBlock(ci, 'forge-test');
    const steps = job.split(/(?=^      - name: )/m);
    const findStep = (name) => {
        const index = steps.findIndex(step => step.startsWith(`      - name: ${name}\n`));
        assert.notEqual(index, -1, `missing step: ${name}`);
        return index;
    };
    const forge = findStep('Build forge package');
    const download = findStep('Download the addon');
    const build = findStep('Build messaging consumers');
    const connector = findStep('Run connector contracts and regressions');
    const container = findStep('Run container messaging regressions');
    assert.match(steps[download], /uses: actions\/download-artifact@v4/);
    assert.ok(steps[download].includes('name: coc-native-${{ matrix.os }}'));
    assert.match(steps[download], /path: packages\/coc-native/);
    assert.ok(forge < build && download < build && build < connector && build < container);
    assert.match(steps[build], /run: npm run build -w packages\/coc-connector -w packages\/coccontainer\n/);
    assert.match(steps[connector], /run: npm run test:run -w packages\/coc-connector\n/);
    assert.match(steps[container], /run: npm run test:run -w packages\/coccontainer -- test\/messaging test\/server\/messaging-config\.test\.ts test\/server\/messaging-routes\.test\.ts test\/config\.test\.ts\n/);
    for (const index of [forge, download, build, connector, container]) {
        assert.doesNotMatch(steps[index], /^        (?:if|continue-on-error):/m,
            'consumer validation and its prerequisites must run and fail normally on every platform');
    }
});

test('messaging workflow guard and connector type contract stay in required checks', () => {
    assert.match(jobBlock(ci, 'workflow-policy-test'), /node --test [^\n]*scripts\/native-addon-workflow\.test\.mjs/);
    const pkg = JSON.parse(readFileSync(new URL('../packages/coc-connector/package.json', import.meta.url), 'utf8'));
    assert.equal(pkg.scripts['test:run'], 'npm run test:types && vitest run');
});

// ── Keeping coc-native off the critical path ──────────────────────────────────

const PLATFORM_MATRICES = ["coc-native", "forge-test", "coc-test", "coc-desktop-test"];

// GitHub's macOS ARM64 pool runs dry for hours at a time, and a macOS leg that
// never gets a runner cancels coc-native as a whole, skipping every Linux and
// Windows consumer behind it. Main always runs macOS; a pull request only when
// it touches the code macOS-specific breakage lives in.
test("pull requests run macOS only when native or desktop code changes", () => {
    const changes = jobBlock(ci, "changes");
    assert.match(changes, /if \[ "\$EVENT" = pull_request \]; then/);
    assert.ok(changes.includes(`code="$(grep -vE '\\.md$' <<<"$files" || true)"`), "Markdown alone must not trigger macOS");
    assert.ok(changes.includes("grep -qE '^(packages/coc-native/|packages/coc-desktop/|\\.github/workflows/ci\\.yml$)' <<<\"$code\""),
        "the macOS path filter must cover the native and desktop packages and this workflow");
    assert.match(changes, /echo 'exclude=\[\]'/);
    assert.match(changes, /echo 'exclude=\[\{"os":"macos-15"\}\]'/);
    for (const name of PLATFORM_MATRICES) {
        const job = jobBlock(ci, name);
        const output = name === "coc-test" ? "coc_test_exclude" : "exclude";
        assert.match(job, /^    needs: \[[^\n]*\bchanges\b/m, `${name} must wait for the platform choice`);
        assert.match(job, new RegExp(`^        exclude: \\$\\{\\{ fromJSON\\(needs\\.changes\\.outputs\\.${output}\\) \\}\\}$`, "m"),
            `${name} must drop macOS when the platform choice says so`);
    }
    // The five macOS coc-test shards are the bulk of a run's macOS demand.
    assert.match(changes, /if \[ "\$EVENT" = pull_request \]; then\n\s+coc_test_exclude='\[\{"os":"macos-15"\}\]'/,
        "pull requests must leave the macOS coc-test shards to main");
    assert.match(changes, /coc_test_exclude='\[\]'\n/, "main must run the macOS coc-test shards");
    const gate = jobBlock(ci, "ci");
    assert.match(gate, /^    needs: \[changes,/m);
    assert.ok(gate.includes('[changes]="${{ needs.changes.result }}"'));
});

// Most pull requests never touch the Rust, and rebuilding it took 15-40 minutes
// on the critical path. The binaries are restored from an earlier run with the
// same inputs; the N-API suite still runs against them every time.
test("coc-native reuses binaries built from the same sources", () => {
    const job = jobBlock(ci, "coc-native");
    const steps = job.split(/(?=^      - name: )/m);
    const step = (name) => {
        const found = steps.find(s => s.startsWith(`      - name: ${name}\n`));
        assert.ok(found, `coc-native has no step named ${name}`);
        return found;
    };
    const restore = step("Restore native binaries built from the same sources");
    assert.match(restore, /uses: actions\/cache\/restore@v5/);
    const key = restore.match(/key: (.*)$/m)[1];
    for (const input of ["steps.native-key.outputs.rustc", "'packages/coc-native/rust/**'", "'!packages/coc-native/rust/target/**'",
        "'packages/coc-native/scripts/**'", "'packages/coc-native/src/**'", "'packages/coc-native/test/**'", "'packages/coc-native/package.json'",
        "'packages/coc-native/tsconfig.json'", "'packages/coc-native/vitest.config.ts'", "'scripts/stage-native-binaries.mjs'"]) {
        assert.ok(key.includes(input), `the native cache key must cover ${input}`);
    }
    const save = step("Save the native binaries for runs with the same sources");
    const paths = (block) => block.slice(block.indexOf("path: |")).split("\n").slice(1).filter(l => /^ {12}\S/.test(l)).join("\n");
    assert.equal(paths(save), paths(restore), "save and restore must cover the same files");
    for (const binary of ["*.node", "coc-symbols-lsp.*", "skiff.*.exe", "skiff.darwin-*", "rust/target/debug/skiff"]) {
        assert.ok(paths(restore).includes(`packages/coc-native/${binary}`), `the native cache must hold ${binary}`);
    }
    assert.ok(job.indexOf("- name: Save the native binaries") > job.indexOf("- name: Verify both native binaries survived the suite"),
        "only binaries that survived the suite may be cached");

    const miss = "steps.native-cache.outputs.cache-hit != 'true'";
    const first = steps.findIndex(s => s.startsWith("      - name: Cache Rust build\n"));
    const npm = steps.findIndex(s => s.startsWith("      - name: Install dependencies\n"));
    const gated = [...steps.slice(first, npm), step("Install dependencies"), step("Build the addon"), step("Build the Intel WKWebView helper"),
        step("Check the generated bindings are current"), step("Run N-API boundary and parity tests"), save];
    for (const s of gated) {
        assert.ok(s.split("\n")[1].startsWith(`        if: ${miss}`), `this step must be skipped on a cache hit:\n${s.split("\n")[0]}`);
    }
    for (const name of ["Verify both native binaries survived the suite", "Upload the native binaries"]) {
        assert.doesNotMatch(step(name), /native-cache/, `${name} must run on a cache hit too`);
    }
});

test("CI builds the addon without the shipping LTO settings", () => {
    const job = jobBlock(ci, "coc-native");
    assert.match(job, /^      CARGO_PROFILE_RELEASE_LTO: 'false'$/m);
    assert.match(job, /^      CARGO_PROFILE_RELEASE_CODEGEN_UNITS: '16'$/m);
    const release = readFileSync(new URL("../.github/workflows/release.yml", import.meta.url), "utf8");
    assert.doesNotMatch(release, /CARGO_PROFILE_RELEASE_(LTO|CODEGEN_UNITS)/, "release builds keep the workspace profile");
});

// A docs-only pull request has nothing to build or test. Every job that boots
// the server waits on coc-native, so skipping it there skips them all, and the
// gate accepts those skips only for a docs-only change.
test("docs-only pull requests skip the build and test suites", () => {
    const changes = jobBlock(ci, "changes");
    assert.ok(changes.includes(`! grep -qvE '(\\.md$|^docs/)' <<<"$files"`), "docs-only means every file is Markdown or under docs/");
    assert.match(changes, /^ {6}docs_only: \$\{\{ steps\.platforms\.outputs\.docs_only \}\}$/m);
    assert.match(jobBlock(ci, "coc-native"), /^    if: needs\.changes\.outputs\.docs_only != 'true'$/m);
    const gate = jobBlock(ci, "ci");
    assert.match(gate, /if \[\[ "\$status" == "skipped" && "\$docs_only" == "true" \]\]; then\n\s+continue/);
});

test("a new push to a pull request cancels its superseded run, never a main run", () => {
    assert.match(ci, /^concurrency:\n  group: ci-\$\{\{ github\.event_name \}\}-\$\{\{ github\.event\.pull_request\.number \|\| github\.sha \}\}\n  cancel-in-progress: \$\{\{ github\.event_name == 'pull_request' \}\}$/m);
});

// Pull requests already ran the gate on the merged tree, so a push to main only
// refreshes the native binary cache every pull request restores from (a cache
// saved on a pull request is private to it). The full suite, including the
// macOS coc-test shards and live WKWebView contracts pull requests leave to
// main, runs nightly and on demand.
test("main runs the full suite nightly, and a push only refreshes the native cache", () => {
    assert.match(ci, /^on:\n  push:\n    branches: \[main\]\n  pull_request:\n    branches: \[main\]\n  schedule:\n    - cron: '[^']+'\n  workflow_dispatch:\n/m);
    const jobs = [...ci.matchAll(/^  ([\w-]+):\n    runs-on:/gm)].map(m => m[1]);
    for (const name of jobs) {
        const job = jobBlock(ci, name);
        const pushOnly = /^    if: github\.event_name != 'push'$/m.test(job);
        if (["changes", "coc-native", "ci"].includes(name)) {
            assert.ok(!pushOnly, `${name} must run on a push to main`);
        } else if (name !== "coc-coverage") {
            assert.ok(pushOnly, `${name} must skip a push to main and run nightly instead`);
        }
    }
    assert.match(jobBlock(ci, "coc-coverage"), /^    needs: \[coc-test\]$/m, "coc-coverage skips with coc-test");
    assert.match(jobBlock(ci, "ci"), /if \[\[ "\$\{\{ github\.event_name \}\}" == "push" \]\]; then docs_only=true; fi/);
});

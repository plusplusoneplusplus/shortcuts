import assert from "node:assert/strict";
import { existsSync, mkdtempSync, readdirSync, readFileSync, rmSync, statSync } from "node:fs";
import { spawnSync } from "node:child_process";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";
import { expandedSteps, loadWorkflow } from "./ci/workflow.mjs";

// coc-test's fifteen shards used to repeat the same seven-step build prelude,
// and e2e's four shards repeated it too -- on top of `Build coc package`, which
// runs scripts/prebuild.mjs and rebuilds every one of those packages anyway.
// The prelude now happens once, in `build-shared`, and ships as a single
// tarball. These tests pin the three things that make that safe:
//
//   1. build-shared is not gated behind coc-native, so coc-test starts no later
//      than it did before.
//   2. the tarball carries every workspace dist/ the coc suite resolves at
//      runtime -- which is exactly the packages vitest.config.ts does *not*
//      alias to src/.
//   3. neither consumer has quietly grown its build steps back.

const repoRoot = fileURLToPath(new URL("../", import.meta.url));
const ci = readFileSync(path.join(repoRoot, ".github", "workflows", "ci.yml"), "utf8");

/** A top-level job's body, from its `  <name>:` line to the next job's. */
function jobBlock(name) {
    const lines = ci.split(/\r?\n/);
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

const buildShared = jobBlock("build-shared");

/**
 * build-shared's workspace builds in run order: one entry per
 * `npm run <script> -w packages/<pkg>` line across its steps.
 */
function buildCommands() {
    return expandedSteps(loadWorkflow().jobs["build-shared"]).flatMap((step) =>
        [...(step.run ?? "").matchAll(/^\s*npm run ([\w:-]+) -w packages\/([\w-]+)\s*$/gm)].map((m) => ({ script: m[1], pkg: m[2] })));
}
const builtPackages = () => buildCommands().filter(({ script }) => script === "build").map(({ pkg }) => pkg);
const cocTest = jobBlock("coc-test");
const e2e = jobBlock("e2e");

// ---------------------------------------------------------------------------
// The build job itself
// ---------------------------------------------------------------------------

// The whole point of a separate build job is that it costs coc-test nothing in
// start time. Gating it on coc-native (a Rust build, by far the longest job in
// the graph) would serialise it behind that and make coc-test start later than
// it did when it built its own prelude. Nothing here compiles against the
// addon's `.node` binary -- `Build coc-native package` is plain tsc over src/.
test("build-shared runs beside coc-native rather than behind it", () => {
    assert.doesNotMatch(
        buildShared,
        /^ {4}needs:/m,
        "build-shared must not declare `needs`; a gate on coc-native would delay every coc-test shard",
    );
});

// One ubuntu build serves the macOS and Windows shards. That holds only while
// the output stays platform-independent, so a second `runs-on` here would mean
// somebody found a reason it does not -- and that reason belongs in a comment,
// not in a silent matrix.
test("build-shared is a single ubuntu job, not one per OS", () => {
    assert.match(buildShared, /^ {4}runs-on: ubuntu-latest$/m);
    assert.doesNotMatch(buildShared, /^ {4}strategy:/m);
});

// upload-artifact is dominated by per-file overhead, and the SPA bundle alone
// is ~1600 files. Uploading the directories raw costs more than the build time
// being removed; one .tar.gz does not.
test("build-shared uploads one tarball, not loose directories", () => {
    assert.match(buildShared, /tar -czf shared-build\.tar\.gz/);
    const uploadPath = /name: shared-build\n\s+path: (?<path>\S+)\n/.exec(buildShared);
    assert.ok(uploadPath, "build-shared must upload an artifact named shared-build");
    assert.equal(uploadPath.groups.path, "shared-build.tar.gz");
    assert.match(buildShared, /retention-days: 1/);
});

/** The dist paths listed in build-shared's `tar -czf` invocation. */
function packedPaths() {
    const tar = /tar -czf shared-build\.tar\.gz \\\n(?<body>(?: +\S+ ?\\?\n)+)/.exec(buildShared);
    assert.ok(tar, "could not parse build-shared's tar invocation");
    return tar.groups.body
        .split("\n")
        .map((line) => line.replace(/\\$/, "").trim())
        .filter(Boolean);
}

/** The `@plusplusoneplusplus/*` names in a prebuild.mjs REQUIRED_BUILD_WORKSPACES. */
function requiredBuildWorkspaces(pkg) {
    const source = readFileSync(
        path.join(repoRoot, "packages", pkg, "scripts", "prebuild.mjs"),
        "utf8",
    );
    const list = /REQUIRED_BUILD_WORKSPACES = \[(?<body>[^\]]+)\]/.exec(source);
    assert.ok(list, `could not read REQUIRED_BUILD_WORKSPACES from packages/${pkg}/scripts/prebuild.mjs`);
    return [...list.groups.body.matchAll(/@plusplusoneplusplus\/([\w-]+)/g)].map((m) => m[1]);
}

// build-shared has three build steps, but packs five directories: `npm run build`
// in packages/forge runs forge's prebuild first, which builds coc-core,
// coc-native and coc-shared. That is load-bearing and easy to
// lose -- if forge ever drops its prebuild, the tarball would ship three empty
// slots and every coc-test shard would fail on a runner. Tie the packed list to
// what the job can actually produce.
test("every packed path is something a step in the job produces", () => {
    const explicit = buildCommands().map(({ pkg }) => pkg);
    const produced = new Set(explicit);
    if (explicit.includes("forge")) {
        for (const pkg of requiredBuildWorkspaces("forge")) produced.add(pkg);
    }

    for (const packed of packedPaths()) {
        const pkg = /^packages\/(?<pkg>[\w-]+)\//.exec(packed);
        assert.ok(pkg, `packed path ${packed} is not under packages/`);
        assert.ok(
            produced.has(pkg.groups.pkg),
            `build-shared packs ${packed}, but no step in the job builds packages/${pkg.groups.pkg} ` +
                `-- not directly, and not through forge's prebuild either`,
        );
    }
});

// ---------------------------------------------------------------------------
// The payload covers what the coc suite actually resolves
// ---------------------------------------------------------------------------

/** The `find:` values of packages/coc's vitest resolve aliases. */
function vitestAliases() {
    const config = readFileSync(path.join(repoRoot, "packages", "coc", "vitest.config.ts"), "utf8");
    return [...config.matchAll(/find: '(?<find>@plusplusoneplusplus\/[^']+)'/g)].map(
        (m) => m.groups.find,
    );
}

/**
 * Every `@plusplusoneplusplus/*` specifier packages/coc *statically* imports
 * from src/ or test/.
 *
 * Static only, on purpose. `vi.mock()` registers a stub before the specifier is
 * ever resolved, so it never needs a dist/ on the runner.
 */
function cocWorkspaceImports() {
    const found = new Set();
    const roots = ["src", "test"].map((dir) => path.join(repoRoot, "packages", "coc", dir));
    const walk = (dir) => {
        for (const entry of readdirSync(dir)) {
            const full = path.join(dir, entry);
            if (statSync(full).isDirectory()) {
                if (entry !== "node_modules" && entry !== "dist") walk(full);
                continue;
            }
            if (!/\.(ts|tsx|mts)$/.test(entry)) continue;
            const source = readFileSync(full, "utf8");
            const statik = /(?:\bfrom\s*|^\s*import\s*|\brequire\s*\(\s*)['"](@plusplusoneplusplus\/[\w./-]+)['"]/gm;
            for (const m of source.matchAll(statik)) {
                found.add(m[1]);
            }
        }
    };
    for (const root of roots) walk(root);
    return [...found].sort();
}

// This is the invariant the whole payload list rests on. A specifier the coc
// suite imports is satisfied either by a vitest alias pointing at src/ (no
// build needed) or by that package's dist/ riding in the tarball. Adding an
// import of a package that has neither -- say `coc-sandboxes/other`, which
// the current aliases do not cover -- makes every coc-test shard fail with
// ERR_MODULE_NOT_FOUND on a runner and nowhere else. It fails here instead.
test("every workspace package the coc suite imports is aliased to src or packed", () => {
    const aliases = vitestAliases();
    const packedPackages = new Set(
        packedPaths().map((packed) => /^packages\/([\w-]+)\//.exec(packed)[1]),
    );

    for (const specifier of cocWorkspaceImports()) {
        // Vite matches a string alias as a prefix, so `coc-api` covers its
        // subpaths and the longest matching alias is what actually resolves.
        const aliased = aliases.some(
            (find) => specifier === find || specifier.startsWith(`${find}/`),
        );
        if (aliased) continue;

        const pkg = specifier.split("/")[1];
        // A self-reference (coc's own `@plusplusoneplusplus/coc/server`) never
        // resolves through the shared build.
        if (pkg === "coc") continue;
        assert.ok(
            packedPackages.has(pkg),
            `packages/coc imports "${specifier}", which no vitest alias redirects to src/, ` +
                `but build-shared does not pack packages/${pkg}/dist -- coc-test would fail to resolve it`,
        );
    }
});

// The flip side: a package that *is* fully aliased must not be packed. Building
// and shipping a dist/ nothing reads is the waste this change exists to remove,
// and it is invisible once it is in the tarball.
test("no fully aliased package is packed into the shared build", () => {
    const aliases = vitestAliases();
    const imports = cocWorkspaceImports();
    for (const packed of packedPaths()) {
        const pkg = /^packages\/([\w-]+)\//.exec(packed)[1];
        const specifiers = imports.filter((s) => s.split("/")[1] === pkg);
        if (specifiers.length === 0) continue;
        const allAliased = specifiers.every((specifier) =>
            aliases.some((find) => specifier === find || specifier.startsWith(`${find}/`)),
        );
        assert.ok(
            !allAliased,
            `build-shared packs packages/${pkg}/dist, but vitest aliases every specifier the coc ` +
                `suite imports from it to src/ -- nothing reads that dist, so drop it from the tar`,
        );
    }
});

// The dashboard bundle: test/server/spa-test-helpers.ts and
// test/server/queue-resolved-prompt.test.ts read
// packages/coc-dashboard/dist/bundle.js off disk (the server serves it from
// there in the monorepo), so the esbuild output has to travel with the tarball
// or those tests hit ENOENT.
test("the shared build carries the dashboard bundle", () => {
    assert.ok(
        packedPaths().includes("packages/coc-dashboard/dist"),
        "the coc suite reads packages/coc-dashboard/dist/bundle.js from disk",
    );
});

// ---------------------------------------------------------------------------
// The consumers
// ---------------------------------------------------------------------------

test("coc-test downloads the shared build instead of rebuilding it", () => {
    assert.match(cocTest, /^ {4}needs: \[coc-native-linux, coc-server-linux, build-shared, changes\]$/m);
    assert.match(jobBlock("coc-test-windows"), /^ {4}needs: \[coc-native, coc-server, build-shared, changes\]$/m);
    assert.match(cocTest, /name: shared-build\n/);
    assert.match(cocTest, /tar -xzf shared-build\.tar\.gz/);
});

// bsdtar on windows-latest reads gzip fine, but only `shell: bash` resolves the
// relative tarball path the way the linux and macOS runners do -- the default
// pwsh shell is a different lane and does not need to be a second one.
test("coc-test unpacks the shared build through bash on every runner", () => {
    const unpack = /- name: Unpack the shared build output\n(?<body>(?: {8}.*\n)+)/.exec(cocTest);
    assert.ok(unpack, "coc-test must have an unpack step");
    assert.match(unpack.groups.body, /shell: bash/);
});

// The regression this change exists to prevent: fifteen shards each paying for
// the same tsc and esbuild runs.
test("coc-test runs no package build steps of its own", () => {
    assert.doesNotMatch(
        cocTest,
        /^ {6}- name: Build /m,
        "coc-test must not rebuild anything; the shared-build artifact is the build",
    );
});

test("macOS coc tests leave time for diagnostics after a stalled test step", () => {
    const jobTimeout = /^ {4}timeout-minutes: (\d+)$/m.exec(cocTest);
    assert.ok(jobTimeout, "coc-test needs a bounded job lifetime");
    const step = /- name: Run macOS coc tests[^\n]*\n(?<body>(?: {8}.*\n|\n)+)/.exec(cocTest);
    assert.ok(step, "macOS must have its own bounded diagnostic test step");
    const body = step.groups.body;
    const stepTimeout = /timeout-minutes: (\d+)/.exec(body);
    assert.ok(stepTimeout, "a step timeout must allow diagnostic upload before the job ends");
    assert.ok(Number(stepTimeout[1]) < Number(jobTimeout[1]));
    const processTimeout = /COC_VITEST_TIMEOUT_MS: '(\d+)'/.exec(body);
    assert.ok(processTimeout, "the wrapper must stop test processes before GitHub cancels the step");
    assert.ok(Number(processTimeout[1]) < Number(stepTimeout[1]) * 60_000);
    assert.match(body, /COC_VITEST_SAMPLE_IDLE_MS: '120000'/);
    assert.match(body, /COC_VITEST_DIAGNOSTICS_DIR: \$\{\{ runner\.temp \}\}\/coc-test-\$\{\{ matrix\.shard \}\}-samples/);
    assert.match(body, /if: runner\.os == 'macOS'/);
    assert.match(body, /shell: bash/);
    assert.match(body, /set -o pipefail/);
    assert.match(body, /npm run test:run -- --project node --shard=\$\{\{ matrix\.shard \}\}\/5/);
    assert.match(body, /--reporter=verbose --reporter=hanging-process --logHeapUsage/);
    assert.match(body, /--logHeapUsage > "\$log" 2>&1 \|\| status=\$\?/);
    assert.match(body, /tail -c 32768 "\$log"/);
    assert.match(body, /exit "\$status"/);
    assert.doesNotMatch(body, /\btee\b/);
    assert.doesNotMatch(body, /continue-on-error|\|\| true|--passWithNoTests|--dangerouslyIgnoreUnhandledErrors/);
});

test("macOS log routing retains complete output and the command's exit status", { skip: process.platform === "win32" }, () => {
    const step = /- name: Run macOS coc tests[^\n]*\n(?<body>(?: {8}.*\n|\n)+)/.exec(cocTest);
    const run = /        run: \|\n(?<script>(?: {10}.*\n)+)/.exec(step.groups.body);
    const script = run.groups.script.replace(/^ {10}/gm, "").replaceAll("${{ matrix.shard }}", "1");
    const directory = mkdtempSync(path.join(os.tmpdir(), "coc-ci-logs-"));
    try {
        for (const status of [0, 17, 124]) {
            const fixture = `npm() {
                printf 'test-start\\n'
                head -c 2200000 /dev/zero | tr '\\000' x
                printf '\\ntest-end\\n' >&2
                return ${status}
            }\n`;
            const result = spawnSync("bash", ["-e", "-c", fixture + script], {
                env: { ...process.env, RUNNER_TEMP: directory },
                encoding: "utf8",
                timeout: 10_000,
            });
            assert.ifError(result.error);
            assert.equal(result.status, status, "logging must not turn a failed test command green");
            assert.ok(Buffer.byteLength(result.stdout) < 33_000, "terminal output must have a byte bound");
            assert.match(result.stdout, /test-end/);
            assert.match(result.stdout, new RegExp(`CoC test exit status: ${status}`));
            const log = readFileSync(path.join(directory, "coc-test-1.log"), "utf8");
            assert.ok(log.length > 2_200_000, "the artifact must retain output beyond the runner's first log block");
            assert.ok(log.startsWith("test-start\n"));
            assert.ok(log.endsWith("\ntest-end\n"), "stderr must be retained too");
        }
    } finally {
        rmSync(directory, { recursive: true, force: true });
    }
});

test("macOS coc test diagnostics upload on failure with shard-specific names", () => {
    const step = /- name: Upload macOS coc test diagnostics\n(?<body>(?: {8}.*\n|\n)+)/.exec(cocTest);
    assert.ok(step, "macOS needs persistent logs even when tests time out");
    assert.match(step.groups.body, /if: always\(\) && runner\.os == 'macOS'/);
    assert.match(step.groups.body, /uses: actions\/upload-artifact@v4/);
    assert.match(step.groups.body, /name: coc-test-diagnostics-\$\{\{ matrix\.os \}\}-\$\{\{ matrix\.shard \}\}/);
    assert.match(step.groups.body, /path: \|\n\s+\$\{\{ runner\.temp \}\}\/coc-test-\$\{\{ matrix\.shard \}\}\.log/);
    assert.match(step.groups.body, /\$\{\{ runner\.temp \}\}\/coc-test-\$\{\{ matrix\.shard \}\}-samples/);
});

test("macOS coc shards run every assigned file with one worker", () => {
    const step = /- name: Run macOS coc tests[^\n]*\n(?<body>(?: {8}.*\n|\n)+)/.exec(cocTest);
    assert.ok(step);
    assert.match(step.groups.body, /--shard=\$\{\{ matrix\.shard \}\}\/5 --maxWorkers=1\b/);
    assert.doesNotMatch(step.groups.body, /--exclude|--testNamePattern|--passWithNoTests|continue-on-error/);
    assert.match(cocTest, /shard: \[1, 2, 3, 4, 5\]/);
    const windows = /- name: Run coc tests[^\n]*\n(?<body>(?: {8}.*\n|\n)+)/.exec(cocTest);
    assert.ok(windows);
    assert.doesNotMatch(windows.groups.body, /--maxWorkers/);
    const coverage = /- name: Run coc tests with coverage[^\n]*\n(?<body>(?: {8}.*\n|\n)+)/.exec(cocTest);
    assert.ok(coverage);
    assert.doesNotMatch(coverage.groups.body, /--maxWorkers/);
});

// e2e, coc-serve-smoke and coc-desktop-test all boot the real server. They used
// to build it themselves (nine builds per run, 1-2 minutes each); build-server
// now builds it once and ships every workspace dist/ as one tarball.
const buildServer = jobBlock("build-server");
const SERVER_BUILD_CONSUMERS = ["e2e", "coc-serve-smoke", "coc-serve-smoke-windows", "coc-desktop-test", "coc-desktop-test-windows"];

test("build-server builds the server and coc-desktop once and packs every dist", () => {
    assert.match(buildServer, /^ {4}runs-on: ubuntu-latest$/m);
    assert.doesNotMatch(buildServer, /^ {4}strategy:/m);
    for (const pkg of ["coc", "coc-desktop"]) {
        assert.match(buildServer, new RegExp(`npm run build -w packages/${pkg}\n`));
    }
    assert.match(buildServer, /tar -czf server-build\.tar\.gz packages\/\*\/dist packages\/coc\/src\/server\/core\/build-info\.ts/);
    assert.match(buildServer, /name: server-build\n\s+path: server-build\.tar\.gz\n/);
});

test("server-booting full-tier jobs download the server build instead of rebuilding it", () => {
    for (const name of SERVER_BUILD_CONSUMERS) {
        const job = jobBlock(name);
        // Each waits for its own OS's addon alone.
        const gate = name.endsWith("-windows") ? "coc-native" : "coc-native-linux";
        assert.match(job, new RegExp(`^ {4}needs: \\[${gate}, ${gate.replace("coc-native", "coc-server")}, changes, build-server\\]$`, "m"), name);
        if (name.endsWith("-windows")) {
            // The Windows twin runs its Linux job's steps through a YAML alias.
            const linux = name.replace(/-windows$/, "");
            assert.match(jobBlock(linux), new RegExp(`^ {4}steps: &${linux}-steps$`, "m"), linux);
            assert.match(job, new RegExp(`^ {4}steps: \\*${linux}-steps$`, "m"), name);
            continue;
        }
        assert.match(job, /name: server-build\n/, name);
        assert.match(job, /tar -xzf server-build\.tar\.gz/, name);
        assert.doesNotMatch(job, /^ {6}- name: Build /m, `${name} must not rebuild the server`);
        assert.doesNotMatch(job, /npm run build(:packages)?\b/, `${name} must not rebuild the server`);
    }
});

test("prebuild still covers every workspace build-server relies on it for", () => {
    const prebuild = readFileSync(
        path.join(repoRoot, "packages", "coc", "scripts", "prebuild.mjs"),
        "utf8",
    );
    const list = /REQUIRED_BUILD_WORKSPACES = \[(?<body>[^\]]+)\]/.exec(prebuild);
    assert.ok(list, "could not read REQUIRED_BUILD_WORKSPACES from prebuild.mjs");
    for (const pkg of ["coc-core", "coc-native", "coc-shared", "forge"]) {
        assert.match(
            list.groups.body,
            new RegExp(`@plusplusoneplusplus/${pkg}'`),
            `e2e no longer builds ${pkg} explicitly, so prebuild.mjs must still build it`,
        );
    }
});

// ---------------------------------------------------------------------------
// The SPA bundle's own build-time dependencies
// ---------------------------------------------------------------------------

/**
 * Every `@plusplusoneplusplus/*` package the SPA client sources import.
 *
 * These are a different question from `cocWorkspaceImports()`: vitest's aliases
 * do not apply to `npm run build:client`, which is esbuild resolving each
 * specifier through node_modules -- i.e. through the workspace symlink to the
 * package's `main`. A package whose `main` points into dist/ has to be *built*
 * before the bundle step runs, whether or not its dist/ is ever packed.
 */
function spaWorkspaceImports() {
    const found = new Set();
    const walk = (dir) => {
        for (const entry of readdirSync(dir)) {
            const full = path.join(dir, entry);
            if (statSync(full).isDirectory()) {
                if (entry !== "node_modules" && entry !== "dist") walk(full);
                continue;
            }
            if (!/\.(ts|tsx|mts|js|jsx)$/.test(entry)) continue;
            const source = readFileSync(full, "utf8");
            const statik = /(?:\bfrom\s*|^\s*import\s*|\brequire\s*\(\s*)['"](@plusplusoneplusplus\/[\w./-]+)['"]/gm;
            for (const m of source.matchAll(statik)) found.add(m[1].split("/").slice(0, 2).join("/"));
        }
    };
    walk(path.join(repoRoot, "packages", "coc-dashboard", "src"));
    return [...found].sort();
}

// The regression that shipped: `Build coc-client package` was dropped from the
// prelude on the grounds that nothing reads its dist/ -- true of the *tests*,
// which resolve it through a vitest alias to src/, and false of the SPA build
// one step earlier, which had been relying on that step all along. The bundle
// step failed with `Could not resolve "@plusplusoneplusplus/coc-client"`.
//
// Runtime resolution and build-time resolution are separate questions here, so
// they need separate tests. This is the build-time one.
test("build-shared builds every workspace package the SPA bundle imports", () => {
    const built = new Set(builtPackages());
    for (const pkg of requiredBuildWorkspaces("forge")) built.add(pkg);

    for (const specifier of spaWorkspaceImports()) {
        const pkg = specifier.split("/")[1];
        const manifestPath = path.join(repoRoot, "packages", pkg, "package.json");
        // Not a workspace: installed already built from npm (the tiptap packages).
        if (!existsSync(manifestPath)) continue;
        const manifest = JSON.parse(readFileSync(manifestPath, "utf8"));
        // A package served straight from src/ needs no build step.
        const entry = manifest.main ?? "";
        if (!entry.includes("dist")) continue;

        assert.ok(
            built.has(pkg),
            `the SPA client imports "${specifier}" and packages/${pkg}'s main is "${entry}", ` +
                `but no step in build-shared builds packages/${pkg} -- ` +
                `\`npm run build:client\` will fail with "Could not resolve ${specifier}"`,
        );
    }
});

// Ordering matters as much as presence: a build step that lands *after* the
// bundle step is the same failure with a step in the job to disprove it.
test("the SPA bundle step runs after every package build step it depends on", () => {
    const commands = buildCommands();
    const bundleStep = commands.findIndex(({ script, pkg }) => script === "build" && pkg === "coc-dashboard");
    assert.notEqual(bundleStep, -1, "build-shared must have a step building the dashboard bundle");

    const builtAfter = commands.slice(bundleStep + 1).map(({ pkg }) => pkg);
    for (const specifier of spaWorkspaceImports()) {
        const pkg = specifier.split("/")[1];
        assert.ok(
            !builtAfter.includes(pkg),
            `packages/${pkg} is built after the SPA bundle step, but the bundle imports ` +
                `"${specifier}" -- move that build step above it`,
        );
    }
});

import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { spawnSync } from "node:child_process";
import test from "node:test";
import { buildServerArchive } from "./build-server-archive.mjs";

const workflow = readFileSync(new URL("../.github/workflows/release.yml", import.meta.url), "utf8");
const nativeBuild = readFileSync(new URL("../.github/actions/native-release-build/action.yml", import.meta.url), "utf8");

/** A top-level job's body, from its `  <name>:` line to the next job's. */
function jobBlock(name) {
    const lines = workflow.split("\n");
    const start = lines.indexOf(`  ${name}:`);
    assert.notEqual(start, -1, `release.yml has no job named ${name}`);
    let end = lines.length;
    for (let i = start + 1; i < lines.length; i++) {
        if (/^ {2}[\w-]+:$/.test(lines[i])) {
            end = i;
            break;
        }
    }
    return lines.slice(start, end).join("\n");
}

test("release workflow can be dispatched for an existing tag", () => {
    assert.match(workflow, /workflow_dispatch:\n\s+inputs:\n\s+tag:/);
    assert.match(workflow, /ref: \$\{\{ github\.event\.inputs\.tag \|\| github\.ref \}\}/);
    assert.match(workflow, /TAG: \$\{\{ github\.event\.inputs\.tag \|\| github\.ref_name \}\}/);
});

test("release workflow accepts stable and prerelease version tags", () => {
    assert.match(workflow, /'v\[0-9\]\+\.\[0-9\]\+\.\[0-9\]\+'/);
    assert.match(workflow, /'v\[0-9\]\+\.\[0-9\]\+\.\[0-9\]\+-\*'/);
});

test("every desktop build stamps the packaged release tag into server metadata", () => {
    for (const name of ["build-mac", "build-win", "build-linux"]) {
        assert.match(jobBlock(name), /env:\n\s+COC_RELEASE_TAG: \$\{\{ github\.event\.inputs\.tag \|\| github\.ref_name \}\}/);
    }
});

test("release workflow publishes prereleases and keeps stable releases draft", () => {
    assert.match(workflow, /IS_PRERELEASE=true[\s\S]*PRERELEASE_FLAG="--prerelease"[\s\S]*DRAFT_FLAGS=\(\)/);
    assert.match(workflow, /IS_PRERELEASE=false[\s\S]*PRERELEASE_FLAG=""[\s\S]*DRAFT_FLAGS=\(--draft\)/);
    assert.match(workflow, /gh release create "\$TAG"[\s\S]*"\$\{DRAFT_FLAGS\[@\]\}"[\s\S]*\$PRERELEASE_FLAG/);
});

test("release workflow heredoc content stays inside the YAML run block", () => {
    assert.doesNotMatch(workflow, /^>/m);
    assert.doesNotMatch(workflow, /^## Install/m);
    assert.doesNotMatch(workflow, /^EOF$/m);
});

test("release workflow builds the native addon on the four supported targets", () => {
    const job = jobBlock("build-native");
    const targets = [
        ["ubuntu-latest", "linux-x64-gnu"],
        ["ubuntu-24.04-arm", "linux-arm64-gnu"],
        ["macos-latest", "darwin-arm64"],
        ["windows-latest", "win32-x64-msvc"],
    ];

    for (const [runner, triple] of targets) {
        assert.match(
            job,
            new RegExp(`- runner: ${runner}\\n\\s+triple: ${triple}`),
            `${triple} must build on ${runner}`,
        );
    }
    assert.doesNotMatch(job, /macos-15-intel|darwin-x64/, "Intel Mac is no longer a release target");
    assert.doesNotMatch(job, /windows-11-arm|win32-arm64-msvc/, "Windows ARM is no longer a release target");
});

// The nightly main run builds the native binaries so a broken build shows
// before a tag. It keeps no Rust cache: a nightly one (1 to 2 GB a target) was
// evicted from the 10 GB cache before the next night every time.
test("a nightly main run builds the native binaries and publishes nothing", () => {
    assert.match(workflow, /\n  schedule:\n\s+- cron: '[^']+'/);
    assert.doesNotMatch(nativeBuild, /rust-cache/);
    for (const name of ["build-native", "native-rust-tests", "native-addon", "native-server"]) {
        assert.doesNotMatch(jobBlock(name), /^    if:/m, `${name} runs on the schedule too`);
    }
    for (const name of ["build-mac", "build-win", "build-linux", "build-docker"]) {
        assert.match(jobBlock(name), /^    if: github\.event_name != 'schedule'$/m, `${name} must not run on the schedule`);
    }
    assert.match(jobBlock("create-release"), /^    needs: \[build-mac, build-win, build-linux\]$/m);
});

// The tests, the addons and coc-server build side by side (they took 85 to 127
// minutes one after another); build-native waits for all three on its target,
// so nothing ships before that target's Rust tests passed.
test("the native parts build side by side on every target, and the release waits for all of them", () => {
    const native = jobBlock("build-native");
    assert.match(native, /^    needs: \[dependency-security, native-rust-tests, native-addon, native-server\]$/m);
    assert.match(native, /^    strategy: &native-targets$/m);
    for (const [name, part] of [["native-rust-tests", "tests"], ["native-addon", "addon"], ["native-server", "server"]]) {
        const job = jobBlock(name);
        assert.match(job, /^    strategy: \*native-targets$/m, `${name} runs on every target`);
        assert.match(job, /^    container: \$\{\{ matrix\.container \}\}$/m, `${name} builds in the bookworm container on linux`);
        assert.match(job, new RegExp(`uses: \\./\\.github/actions/native-release-build\\n\\s+with:\\n\\s+part: ${part}\\n`));
    }
    assert.doesNotMatch(native, /native-release-build/, "build-native compiles nothing itself");
    assert.match(native, /name: native-addon-\$\{\{ matrix\.triple \}\}[\s\S]*name: native-server-\$\{\{ matrix\.triple \}\}/);
    // None of them needs to write to the repository or the registry.
    for (const name of ["build-native", "native-rust-tests", "native-addon", "native-server"]) {
        assert.match(jobBlock(name), /^    permissions:\n      contents: read\n(?!      )/m, `${name} reads only`);
    }
});

test("the server archive is built and tried on every target and never released", () => {
    const job = jobBlock("server-archive");
    assert.match(job, /^    needs: \[dependency-security, build-native\]$/m);
    assert.doesNotMatch(job, /^    if:/m, "the nightly run builds it too");
    for (const triple of ["linux-x64-gnu", "linux-arm64-gnu", "darwin-arm64", "win32-x64-msvc"]) {
        assert.ok(job.includes(`triple: ${triple}`), triple);
    }
    assert.match(job, /build-server-archive\.mjs[\s\S]*smoke-server-archive\.mjs[\s\S]*name: coc-server-\$\{\{ matrix\.triple \}\}/);
    for (const name of ["create-release", "build-docker"]) {
        assert.doesNotMatch(jobBlock(name), /server-archive|coc-server-/, `${name} must not use it`);
    }
});

test("the server archive has what coc-server reads, and no Node server", t => {
    const root = mkdtempSync(path.join(tmpdir(), "server-archive-test-"));
    t.after(() => rmSync(root, { recursive: true, force: true }));
    const write = (file, text = file) => {
        mkdirSync(path.dirname(path.join(root, file)), { recursive: true });
        writeFileSync(path.join(root, file), text);
    };
    const dist = "packages/coc/dist";
    write(`${dist}/server/core/build-info.js`, 'exports.BUILD_VERSION = exports.BUILD_COMMIT = void 0;\nexports.BUILD_VERSION = "1.2.3";\n');
    for (const file of ["index.js", "server/spa/client/dist/bundle.js", "server/spa/client/dist/bundle.js.map", "server/canvas-extensions/coc-sdk-resolver.mjs", "server/canvas-extensions/tool-script-adapter.mjs"]) {write(`${dist}/${file}`);}
    write("packages/forge/resources/bundled-skills/a/SKILL.md");
    for (const file of ["LICENSE", "scripts/coc-server.service"]) {write(file);}
    for (const name of ["coc-server", "coc-symbols-lsp"]) {write(`packages/coc-native/prebuilt/linux-x64-gnu/${name}.linux-x64-gnu`);}
    for (const name of ["@github/copilot-sdk-linux-x64", "@openai/codex", "@openai/codex/node_modules/@openai/codex-linux-x64"]) {write(`node_modules/${name}/package.json`);}
    // The SDK brings one of its dependencies in its own folder.
    write("node_modules/@github/copilot-sdk/package.json", '{"dependencies":{"own":"2","shared":"1"}}');
    write("node_modules/@github/copilot-sdk/node_modules/own/package.json");
    write("node_modules/own/package.json");
    write("node_modules/deep/package.json", "{}");
    // Parts of the packages that nothing in the archive uses, beside ones that stay.
    const codex = "@openai/codex-linux-x64/vendor/x86_64-unknown-linux-musl/codex-resources";
    for (const file of ["bwrap", "voice/bin/codex-voice-host"]) {write(`node_modules/@openai/codex/node_modules/${codex}/${file}`);}
    for (const file of ["ripgrep/bin/linux-x64/rg", "ripgrep/bin/linux-arm64/rg", "tgrep/bin/linux-x64/tgrep", "tgrep/bin/linux-arm64/tgrep"]) {write(`node_modules/@github/copilot-sdk-linux-x64/${file}`);}
    write("node_modules/@github/copilot-sdk/node_modules/own/src/index.js");
    write("node_modules/shared/package.json", '{"dependencies":{"deep":"1","koffi":"3","zod":"4"}}');
    for (const file of ["koffi/package.json", "koffi/lib/a.js", "koffi/src/a.cc", "koffi/vendor/a.h", "koffi/doc/a.md", "zod/package.json", "zod/v4/a.js", "zod/src/a.ts"]) {write(`node_modules/${file}`, "{}");}
    const out = path.join(root, "out");
    mkdirSync(out);
    assert.throws(() => buildServerArchive("linux-x64-gnu", out, root), /claude-agent-sdk-linux-x64 is not installed/);

    write("packages/coc/node_modules/@anthropic-ai/claude-agent-sdk-linux-x64/package.json");
    const archive = buildServerArchive("linux-x64-gnu", out, root);
    assert.equal(path.basename(archive), "coc-server-1.2.3-linux-x64-gnu.tar.gz");
    const listed = spawnSync("tar", ["-tzf", path.basename(archive)], { cwd: out, encoding: "utf8" }).stdout;
    const files = listed.split(/\r?\n/).filter(name => name && !name.endsWith("/")).map(name => name.split("/").slice(1).join("/")).sort();
    const coc = "node_modules/@plusplusoneplusplus/coc/dist/server";
    assert.deepEqual(files, [
        "LICENSE",
        "coc",
        "coc-symbols-lsp",
        "coc.service",
        "node_modules/@anthropic-ai/claude-agent-sdk-linux-x64/package.json",
        "node_modules/@github/copilot-sdk-linux-x64/package.json",
        "node_modules/@github/copilot-sdk-linux-x64/ripgrep/bin/linux-x64/rg",
        "node_modules/@github/copilot-sdk-linux-x64/tgrep/bin/linux-x64/tgrep",
        "node_modules/@github/copilot-sdk/node_modules/own/package.json",
        "node_modules/@github/copilot-sdk/node_modules/own/src/index.js",
        "node_modules/@github/copilot-sdk/package.json",
        "node_modules/@openai/codex-linux-x64/package.json",
        `node_modules/${codex}/bwrap`,
        "node_modules/@openai/codex/package.json",
        `${coc}/canvas-extensions/coc-sdk-resolver.mjs`,
        `${coc}/canvas-extensions/tool-script-adapter.mjs`,
        `${coc}/core/build-info.js`,
        `${coc}/spa/client/dist/bundle.js`,
        "node_modules/@plusplusoneplusplus/forge/resources/bundled-skills/a/SKILL.md",
        "node_modules/deep/package.json",
        "node_modules/koffi/lib/a.js",
        "node_modules/koffi/package.json",
        "node_modules/shared/package.json",
        "node_modules/zod/package.json",
        "node_modules/zod/v4/a.js",
    ]);
});

// The auth and messaging SDKs and the skiff browser helper are tested in their
// own repos (submodules under sdks/); release tests only the crates that live here.
test("release runs the in-repo Rust suites once, in the tests part", () => {
    const commands = [...nativeBuild.matchAll(/^\s+run: (cargo test [^\n]+)/gm)].map(match => match[1]);
    assert.equal(commands.length, 1);
    const command = commands[0];
    assert.match(command, /--locked\b/);
    assert.match(command, /--manifest-path packages\/coc-native\/rust\/Cargo\.toml\b/);
    assert.deepEqual([...command.matchAll(/-p (\S+)/g)].map(match => match[1]).sort(),
        ["coc-native-core", "coc-server"]);
    assert.doesNotMatch(command, /--all-features|--no-default-features|--features/);
    assert.match(nativeBuild, /- name: Run Rust unit tests\n\s+if: inputs\.part == 'tests'\n/);
});

test("release workflow ships the symbols language server with the addon", () => {
    // One build job produces both artifacts, and every consumer resolves them
    // from the same `prebuilt/<triple>/` directory. A release that uploads only
    // the addon leaves C-family navigation with clangd alone — which returns
    // empty for cross-TU definitions on the repositories this targets.
    const job = jobBlock("build-native");
    assert.match(job, /coc-symbols-lsp\.\$\{\{ matrix\.triple \}\}/, "the binary must be uploaded");
    assert.match(job, /coc-symbols-lsp\.\$\{\{ matrix\.triple \}\}\.exe/, "Windows names it .exe");
    assert.match(job, /ls "packages\/coc-native\/coc-symbols-lsp/, "the build must verify it exists");

    for (const [name, triple] of [
        ["build-mac", "darwin-arm64"],
        ["build-win", "win32-x64-msvc"],
        ["build-linux", "linux-x64-gnu"],
        ["build-docker", "linux-x64-gnu"],
    ]) {
        const suffix = triple.startsWith("win32") ? "\\.exe" : "";
        assert.match(
            jobBlock(name),
            new RegExp(`prebuilt/${triple}/coc-symbols-lsp\\.${triple}${suffix}`),
            `${name} must verify the staged ${triple} language server`,
        );
    }
});

test("release ships coc-server, the Rust front, in every desktop app", () => {
    // The desktop app starts the server through it. Built by build:native in
    // build-native, smoke-run there as the release binary, uploaded, staged
    // under prebuilt/<triple>/, and each packaged app's server is smoked
    // through its bundled copy.
    const native = jobBlock("build-native");
    assert.match(native, /ls "packages\/coc-native\/coc-server\.\$\{\{ matrix\.triple \}\}"\*/, "the build must verify it exists");
    assert.match(native, /packages\/coc-native\/coc-server\.\$\{\{ matrix\.triple \}\}\n/, "the binary must be uploaded");
    assert.match(native, /packages\/coc-native\/coc-server\.\$\{\{ matrix\.triple \}\}\.exe/, "Windows names it .exe");
    const smoke = native.indexOf("Smoke the coc-server binary");
    assert.ok(smoke > native.indexOf("uses: ./.github/actions/native-release-build"), "smoke after the build");
    assert.ok(smoke < native.indexOf("Upload the native binaries"), "smoke before the upload");
    assert.match(native, /--help \| grep -F "Usage: coc-server"/);

    for (const [name, triple] of [
        ["build-mac", "darwin-arm64"],
        ["build-win", "win32-x64-msvc"],
        ["build-linux", "linux-x64-gnu"],
    ]) {
        const job = jobBlock(name);
        const suffix = triple.startsWith("win32") ? "\\.exe" : "";
        assert.match(job, new RegExp(`test -f packages/coc-native/prebuilt/${triple}/coc-server\\.${triple}${suffix}\n`),
            `${name} must verify the staged ${triple} coc-server`);
        const smoke = job.indexOf(`run: node scripts/smoke-packaged-coc-server.mjs packages/coc-desktop/release ${triple}\n`);
        assert.ok(smoke > job.indexOf("npm run dist:"), `${name} must smoke the packaged app after building it`);
        assert.ok(smoke < job.indexOf("actions/upload-artifact@v4"), `${name} must smoke it before uploading`);
    }
    for (const triple of ["linux-x64-gnu", "linux-arm64-gnu"]) {
        assert.match(jobBlock("build-docker"), new RegExp(`prebuilt/${triple}/coc-server\\.${triple}\n`));
    }
});

test("desktop builds download only the native addon for their architecture", () => {
    assert.match(jobBlock("build-mac"), /name: coc-native-darwin-arm64/);
    assert.doesNotMatch(jobBlock("build-mac"), /pattern: coc-native-darwin-\*/);
    assert.match(jobBlock("build-win"), /name: coc-native-win32-x64-msvc/);
    assert.doesNotMatch(jobBlock("build-win"), /pattern: coc-native-win32-\*/);
    assert.match(jobBlock("build-linux"), /name: coc-native-linux-x64-gnu/);
    assert.doesNotMatch(jobBlock("build-linux"), /pattern: coc-native-linux-\*/);
});

test("release artifacts cannot bypass the required native addon", () => {
    assert.doesNotMatch(workflow, /allow_native_fallback/);
    for (const name of ["build-mac", "build-win", "build-linux", "build-docker"]) {
        const job = jobBlock(name);
        assert.match(job, /^    needs: \[dependency-security, build-native\]$/m);
        assert.doesNotMatch(job, /needs\.build-native\.result|if: >-/);
        assert.match(job, /Download native addon binaries/);
        assert.match(job, /Stage native addon binaries/);
    }
});

test("release image smoke requires both native indexes", () => {
    const job = jobBlock("build-docker");
    assert.match(job, /!h\.nativeFileIndex\?\.loaded \|\| !h\.nativeNotesIndex\?\.loaded/);
    assert.match(job, /native file index: loaded/);
    assert.match(job, /native Notes index: loaded/);
});

// The release page ships installers and their checksums. The coc-native-* artifacts are the
// raw N-API binaries the build jobs feed to electron-builder (already packed
// inside each installer).
test("release attaches only the CoC installers and their checksums", () => {
    assert.match(workflow, /pattern: coc-\{mac,win,linux\}/);
    assert.match(workflow, /find artifacts -type f \\\( -name '\*\.dmg' -o -name '\*\.exe' -o -name '\*-x64\.AppImage' \\\)/);
    assert.match(workflow, /! -name '\*\.node'/);
    assert.doesNotMatch(workflow, /CoCContainer/);
});

test("Linux desktop packaging builds an x64 AppImage with its matching native and agent runtimes", () => {
    const desktop = JSON.parse(readFileSync(new URL("../packages/coc-desktop/package.json", import.meta.url), "utf8"));
    assert.equal(desktop.scripts["dist:linux"], "electron-builder --linux AppImage --x64 -c.npmRebuild=false");
    assert.deepEqual(desktop.build.linux.target, [{ target: "AppImage", arch: ["x64"] }]);
    assert.equal(desktop.build.linux.artifactName, "CoC-${version}-x64.${ext}");
    assert.equal(desktop.build.linux.executableName, "coc");
    const job = jobBlock("build-linux");
    assert.match(job, /runs-on: ubuntu-latest/);
    assert.match(job, /ref: \$\{\{ github\.event\.inputs\.tag \|\| github\.ref \}\}/);
    assert.match(job, /TAG: \$\{\{ github\.event\.inputs\.tag \|\| github\.ref_name \}\}/);
    assert.match(job, /VERSION="\$\{TAG#v\}"/);
    assert.match(job, /j\.version=process\.env\.VERSION/);
    assert.match(job, /run: npm run build/);
    assert.match(job, /prebuilt\/linux-x64-gnu\/coc-native\.linux-x64-gnu\.node/);
    assert.match(job, /prebuilt\/linux-x64-gnu\/coc-native-sdks\.linux-x64-gnu\.node/);
    assert.match(job, /run: npm run dist:linux\n\s+working-directory: packages\/coc-desktop/);
    assert.match(job, /name: coc-linux\n\s+path: packages\/coc-desktop\/release\/\*-x64\.AppImage\n\s+if-no-files-found: error/);
    assert.ok(job.indexOf("Stage native addon binaries") < job.indexOf("run: npm run dist:linux"));

    // Platform filters must not remove the Linux agent from its own installer.
    for (const [platform, runtime] of [["linux", "linux-x64"], ["mac", "darwin-arm64"], ["win", "win32-x64"]]) {
        const files = [...desktop.build.files, ...desktop.build[platform].files];
        const agent = `node_modules/@github/copilot/${runtime}/copilot`;
        assert.equal(files.some(pattern => pattern.startsWith("!") && path.matchesGlob(agent, pattern.slice(1))), false,
            `${platform} must retain its Copilot runtime`);
        for (const other of ["linux-x64", "darwin-arm64", "win32-x64"].filter(value => value !== runtime)) {
            const foreign = `node_modules/@github/copilot/${other}/copilot`;
            assert.ok(files.some(pattern => pattern.startsWith("!") && path.matchesGlob(foreign, pattern.slice(1))),
                `${platform} must exclude the ${other} Copilot runtime`);
        }
    }
});

// Execute the actual release shell with fixture artifacts and a local gh stub.
// This job runs on Ubuntu, so its GNU shell/tooling checks are Linux-only.
function runRelease(t, artifacts, failHash = false, tag = "v3.5.2") {
    const dir = mkdtempSync(path.join(tmpdir(), "coc-release-"));
    t.after(() => rmSync(dir, { recursive: true, force: true }));
    mkdirSync(path.join(dir, "artifacts"));
    mkdirSync(path.join(dir, "bin"));
    for (const [name, content] of Object.entries(artifacts)) {
        writeFileSync(path.join(dir, "artifacts", name), content);
    }
    const gh = path.join(dir, "bin", "gh");
    writeFileSync(gh, '#!/bin/bash\nprintf "%s\\0" "$@" > "$RELEASE_ARGS"\n');
    chmodSync(gh, 0o755);
    if (failHash) {
        const hash = path.join(dir, "bin", "sha256sum");
        writeFileSync(hash, "#!/bin/bash\necho 'checksum read failed' >&2\nexit 1\n");
        chmodSync(hash, 0o755);
    }
    const block = jobBlock("create-release");
    const script = block.slice(block.indexOf("        run: |\n") + "        run: |\n".length)
        .split("\n").map(line => line.replace(/^ {10}/, "")).join("\n");
    const result = spawnSync("bash", ["--noprofile", "--norc", "-e", "-o", "pipefail", "-c", script], {
        cwd: dir,
        encoding: "utf8",
        env: { ...process.env, PATH: `${path.join(dir, "bin")}:${process.env.PATH}`,
            TAG: tag, OWNER: "fixture", TMPDIR: dir, RELEASE_ARGS: path.join(dir, "args") },
    });
    return { dir, result };
}

test("release uploads matching SHA-256 sidecars for every installer and excludes internal assets", {
    skip: process.platform !== "linux",
}, t => {
    // electron-builder names the Windows installer with spaces; GitHub would upload it with dots.
    const installers = { "CoC-3.5.2-arm64.dmg": "mac installer", "CoC.Setup.3.5.2.exe": "windows installer",
        "CoC-3.5.2-x64.AppImage": "linux app" };
    const { dir, result } = runRelease(t, {
        "CoC-3.5.2-arm64.dmg": "mac installer", "CoC Setup 3.5.2.exe": "windows installer",
        "CoC-3.5.2-x64.AppImage": "linux app", "CoC-3.5.2-arm64.AppImage": "unsupported",
        "coc.node": "native", "latest.yml": "metadata", "CoC Setup 3.5.2.exe.sha256": "stale",
    });
    assert.equal(result.status, 0, result.stderr);
    const args = readFileSync(path.join(dir, "args"), "utf8").split("\0").filter(Boolean);
    const expected = Object.keys(installers).flatMap(name => [`artifacts/${name}`, `artifacts/${name}.sha256`]).sort();
    assert.deepEqual(args.filter(arg => arg.startsWith("artifacts/")).sort(), expected);
    for (const [name, content] of Object.entries(installers)) {
        const digest = createHash("sha256").update(content).digest("hex");
        assert.equal(readFileSync(path.join(dir, "artifacts", `${name}.sha256`), "utf8"), `${digest}  ${name}\n`);
    }
    assert.ok(args.includes("--draft"));
    assert.equal(existsSync(path.join(dir, "artifacts", "coc.node.sha256")), false);
    assert.equal(existsSync(path.join(dir, "artifacts", "CoC-3.5.2-arm64.AppImage.sha256")), false);
});

test("Linux prerelease assets keep their version and published prerelease semantics", {
    skip: process.platform !== "linux",
}, t => {
    const name = "CoC-3.5.2-rc.1-x64.AppImage";
    const { dir, result } = runRelease(t, { [name]: "linux prerelease" }, false, "v3.5.2-rc.1");
    assert.equal(result.status, 0, result.stderr);
    const args = readFileSync(path.join(dir, "args"), "utf8").split("\0").filter(Boolean);
    assert.ok(args.includes("--prerelease"));
    assert.equal(args.includes("--draft"), false);
    assert.deepEqual(args.filter(arg => arg.startsWith("artifacts/")),
        [`artifacts/${name}`, `artifacts/${name}.sha256`]);
    const notes = readFileSync(args[args.indexOf("--notes-file") + 1], "utf8");
    assert.match(notes, /CoC-3\.5\.2-rc\.1-x64\.AppImage/);
});

test("release refuses to publish without eligible installers", { skip: process.platform !== "linux" }, t => {
    const { dir, result } = runRelease(t, { "coc.node": "native", "latest.yml": "metadata" });
    assert.notEqual(result.status, 0);
    assert.match(result.stdout, /No artifacts were downloaded/);
    assert.equal(existsSync(path.join(dir, "args")), false);
});

test("release refuses to publish when checksum generation fails", { skip: process.platform !== "linux" }, t => {
    const { dir, result } = runRelease(t, { "CoC.dmg": "installer" }, true);
    assert.notEqual(result.status, 0);
    assert.match(result.stderr, /checksum read failed/);
    assert.equal(existsSync(path.join(dir, "args")), false);
});

test("the packaged-server smoke finds the app's coc-server, executable and entry", async () => {
    const { packagedApp } = await import("./smoke-packaged-coc-server.mjs");
    const root = mkdtempSync(path.join(tmpdir(), "coc-packaged-"));
    const prebuilt = (resources, triple, name) => {
        const dir = path.join(resources, "app.asar.unpacked/node_modules/@plusplusoneplusplus/coc-native/prebuilt", triple);
        mkdirSync(dir, { recursive: true });
        writeFileSync(path.join(dir, name), "");
        return path.join(dir, name);
    };
    try {
        assert.throws(() => packagedApp(root, "linux-x64-gnu"), /found none/);
        for (const [triple, resources, executable, name] of [
            ["linux-x64-gnu", "linux-unpacked/resources", "linux-unpacked/coc", "coc-server.linux-x64-gnu"],
            ["win32-x64-msvc", "win-unpacked/resources", "win-unpacked/CoC.exe", "coc-server.win32-x64-msvc.exe"],
            ["darwin-arm64", "mac-arm64/CoC.app/Contents/Resources", "mac-arm64/CoC.app/Contents/MacOS/CoC", "coc-server.darwin-arm64"],
        ]) {
            const binary = prebuilt(path.join(root, resources), triple, name);
            const app = packagedApp(root, triple);
            assert.equal(app.binary, binary);
            assert.equal(app.executable, path.join(root, executable));
            assert.equal(app.entry, path.join(root, resources, "app.asar", "dist", "server-entry.js"));
            assert.equal(app.windows, triple.startsWith("win32"));
        }
        // A copy outside app.asar.unpacked (inside the archive) does not count.
        mkdirSync(path.join(root, "elsewhere"), { recursive: true });
        writeFileSync(path.join(root, "elsewhere", "coc-server.linux-x64-gnu"), "");
        assert.equal(packagedApp(root, "linux-x64-gnu").binary.includes("app.asar.unpacked"), true);
        prebuilt(path.join(root, "second/resources"), "linux-x64-gnu", "coc-server.linux-x64-gnu");
        assert.throws(() => packagedApp(root, "linux-x64-gnu"), /expected one/);
    } finally {
        rmSync(root, { recursive: true, force: true });
    }
});

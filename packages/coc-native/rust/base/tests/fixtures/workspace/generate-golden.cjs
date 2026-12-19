// Generates golden.json from coc-core's platform helpers as they were before
// they moved to Rust:
//   node generate-golden.cjs golden.json path/to/pre-port/coc-core/dist
// The pre-port build is `npm run build -w packages/coc-core` at the commit
// before the port (7e6b5a8c4f). Do not regenerate it from the ported package:
// that would compare the port with itself.
//
// Each scenario list in scenarios.json becomes a list of `{ input, expect }`
// (or `{ input, error }` when the helper threw). `process.platform` is set per
// case, but Node's `path` module stays the host's, so cases marked `hostPaths`
// are only valid on a POSIX host and the Rust test skips them on Windows.
'use strict';

const fs = require('fs');
const path = require('path');

const [, , outFile = path.join(__dirname, 'golden.json'), coreDir] = process.argv;
if (!coreDir) {
    console.error('usage: node generate-golden.cjs golden.json path/to/pre-port/coc-core/dist');
    process.exit(2);
}
const core = require(path.resolve(coreDir, 'platform/index.js'));
const scenarios = JSON.parse(fs.readFileSync(path.join(__dirname, 'scenarios.json'), 'utf8'));
const realPlatform = process.platform;

function withPlatform(win32, fn) {
    Object.defineProperty(process, 'platform', { value: win32 ? 'win32' : 'linux', configurable: true });
    core.clearWorkspaceExecutionCaches();
    try {
        return fn();
    } finally {
        Object.defineProperty(process, 'platform', { value: realPlatform, configurable: true });
        core.clearWorkspaceExecutionCaches();
    }
}

function run(input, fn) {
    try {
        return { input, expect: fn() };
    } catch (error) {
        return { input, error: error.message };
    }
}

// The original (module-private) parser, copied verbatim.
function parseDefaultWslDistro(output) {
    const normalized = output.replace(/^\uFEFF/, '').replace(/\u0000/g, '');
    for (const rawLine of normalized.split(/\r?\n/)) {
        const line = rawLine.trimEnd();
        const match = line.match(/^\s*\*\s+(.+?)\s{2,}\S+\s+\d+\s*$/);
        if (match) {
            return match[1].trim();
        }
    }
    return null;
}

/** Contexts as the wire shape the Rust side uses: only defined keys. */
function ctx(context) {
    return JSON.parse(JSON.stringify(context));
}

const golden = {};

golden.pathUtils = {};
for (const name of [
    'toForwardSlashes', 'isWindowsDrivePath', 'isLinuxAbsolutePath', 'isWslUncPath', 'getWslUncRoot',
    'parseWslUncPath', 'trimTrailingPathSeparators', 'windowsPathToWslPath', 'toNativePath',
]) {
    golden.pathUtils[name] = scenarios.paths.map((p) => run(p, () => core[name](p)));
}
golden.pathUtils.toWslUncPath = scenarios.toWslUncPath.map((args) => run(args, () => core.toWslUncPath(...args)));

golden.resolveContext = scenarios.contexts.map((c) =>
    run(c, () => withPlatform(c.win32, () => ctx(core.resolveWorkspaceExecutionContext(c.path ?? undefined)))));

golden.translateForExecution = scenarios.translateForExecution.map((c) =>
    run(c, () => core.translatePathForExecution(c.target, core.resolveWorkspaceExecutionContext(c.ctx))));

golden.hostFilesystem = scenarios.hostFilesystem.map((c) =>
    run(c, () => withPlatform(c.win32, () =>
        core.translatePathForHostFilesystem(c.target, c.ctx ? core.resolveWorkspaceExecutionContext(c.ctx) : undefined))));

golden.resolveIn = scenarios.resolveIn.map((c) =>
    run(c, () => withPlatform(c.win32, () => core.resolvePathInExecutionContext(c.base, ...c.segments))));

golden.resolveHostFilesystem = scenarios.resolveHostFilesystem.map((c) =>
    run(c, () => withPlatform(c.win32, () => core.resolvePathForHostFilesystem(c.base, ...c.segments))));

golden.normalizeExecutionPath = scenarios.normalizeExecutionPath.map((c) =>
    run(c, () => withPlatform(c.win32, () => core.normalizeExecutionPath(c.path))));

golden.isWslPath = scenarios.isWslPath.map((c) =>
    run(c, () => withPlatform(c.win32, () => core.isWslPath(c.path))));

golden.isWithinDirectory = scenarios.isWithinDirectory.map((c) =>
    run(c, () => withPlatform(c.win32, () => core.isWithinDirectory(c.target, c.base))));

golden.buildWslCommandArgs = scenarios.buildWslCommandArgs.map((c) =>
    run(c, () => core.buildWslCommandArgs(
        { kind: 'wsl', linuxWorkingDirectory: c.linux, distro: c.distro ?? undefined, originalWorkingDirectory: c.linux },
        c.argv)));

golden.normalizeWslExecutionPath = scenarios.normalizeWslExecutionPath.map((c) =>
    run(c, () => core.normalizeWslExecutionPath(c.linux, c.distro ?? undefined)));

golden.wslExecutablePath = scenarios.wslExecutablePath.map((root) =>
    run(root, () => {
        const saved = process.env.SystemRoot;
        if (root === null) delete process.env.SystemRoot; else process.env.SystemRoot = root;
        try {
            return core.getWslExecutablePath();
        } finally {
            if (saved === undefined) delete process.env.SystemRoot; else process.env.SystemRoot = saved;
        }
    }));

golden.parseDefaultWslDistro = scenarios.parseDefaultWslDistro.map((o) => run(o, () => parseDefaultWslDistro(o)));

fs.writeFileSync(outFile, JSON.stringify(golden, null, 1) + '\n');
console.log(`wrote ${outFile}`);

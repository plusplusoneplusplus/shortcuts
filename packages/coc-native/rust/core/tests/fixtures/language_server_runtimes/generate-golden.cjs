// Generates golden.json from the TypeScript language-server adapters this
// module replaced (packages/coc/src/server/language-servers/{adapters,
// typescript-adapter,python-adapter,rust-adapter,clangd-adapter,
// symbols-adapter,toolchain-adapter,installer}.ts before the Rust port,
// with ../paths' getRepoDataPath inlined). Compile them to CommonJS:
//   tsc --outDir <dist> --module commonjs --target es2022 --esModuleInterop \
//       --skipLibCheck <the files above>
//   NODE_PATH=node_modules node generate-golden.cjs golden.json <dist>
// (<dist>/language-servers/*.js). Every case runs on a fake host: each probe
// is answered from the case's `fake` and logged in `calls`. Cases run in two
// flavours: POSIX, and Windows (`path` is `path.win32`, `process.platform` is
// `win32`, and coc-native's `resolveServerRoot` is the TypeScript it had
// before PR 2243, on `path.win32`), which is what the adapters saw on each
// host. tests/language_server_runtimes.rs replays both flavours through the
// Rust core; test/language-server-runtimes-boundary.test.ts replays this
// host's flavour through the TS wrapper.
const fs = require('fs');
const os = require('os');
const path = require('path');
const Module = require('module');

const out = path.resolve(process.argv[2]);
const D = path.resolve(process.argv[3]);

const FLAVOURS = {
    posix: { win32: false, platform: 'linux', cwd: '/cwd', node: '/usr/bin/node', home: '/home/someone' },
    win32: { win32: true, platform: 'win32', cwd: 'C:\\cwd', node: 'C:\\Program Files\\nodejs\\node.exe', home: 'C:\\Users\\someone' },
};

for (const key of ['PATH', 'Path', 'path', 'PATHEXT', 'APPDATA', 'ProgramFiles', 'ProgramFiles(x86)', 'GOBIN', 'GOPATH']) {
    delete process.env[key];
}

function load(flavour) {
    const realPlatform = process.platform;
    const pathApi = flavour.win32 ? path.win32 : path.posix;
    const nativeApi = require('@plusplusoneplusplus/coc-native');
    const shim = {
        ...nativeApi,
        // packages/coc/src/server/language-servers/selection.ts at 18d293bc88^.
        resolveServerRoot(definition, workspaceRoot, relativePath, exists = fs.existsSync) {
            const root = pathApi.resolve(workspaceRoot);
            let dir = pathApi.dirname(pathApi.resolve(root, nativeApi.normalizeRelativePath(relativePath)));
            while (dir === root || dir.startsWith(`${root}${pathApi.sep}`)) {
                for (const marker of definition.rootMarkers) {
                    if (exists(pathApi.join(dir, marker))) {
                        return dir;
                    }
                }
                const parent = pathApi.dirname(dir);
                if (parent === dir) {
                    break;
                }
                dir = parent;
            }
            return root;
        },
    };
    for (const file of Object.keys(require.cache)) {
        if (file.startsWith(D)) delete require.cache[file];
    }
    const original = Module._load;
    Module._load = function (request) {
        if (request === 'path') return pathApi;
        if (request === '@plusplusoneplusplus/coc-native') return flavour.win32 ? shim : nativeApi;
        if (request === 'os') return { ...os, homedir: () => flavour.home };
        return original.apply(this, arguments);
    };
    try {
        const load = (name) => require(`${D}/language-servers/${name}.js`);
        return {
            adapters: load('adapters'),
            typescript: load('typescript-adapter'),
            python: load('python-adapter'),
            rust: load('rust-adapter'),
            clangd: load('clangd-adapter'),
            symbols: load('symbols-adapter'),
            toolchain: load('toolchain-adapter'),
            installer: load('installer'),
            repository: load('repository'),
            external: load('external-sources'),
            realPlatform,
        };
    } finally {
        Module._load = original;
    }
}

/** Probe callbacks over a declarative fake, logging every call. */
function fakeDeps(fake, inject, calls) {
    const log = (...entry) => calls.push(entry);
    const fns = {
        exists: (candidate) => {
            log('exists', candidate);
            if ((fake.existsThrows ?? []).includes(candidate)) throw new Error('EACCES');
            const list = fake.exists ?? [];
            return fake.existsCaseInsensitive
                ? list.some((entry) => entry.toLowerCase() === candidate.toLowerCase())
                : list.includes(candidate);
        },
        readJson: (file) => {
            log('readJson', file);
            if ((fake.readJsonThrows ?? []).includes(file)) throw new Error('EIO');
            return (fake.json ?? {})[file];
        },
        readFile: (file) => {
            log('readFile', file);
            if ((fake.readFileThrows ?? []).includes(file)) throw new Error('EACCES');
            return (fake.files ?? {})[file];
        },
        isExecutable: (candidate) => {
            log('isExecutable', candidate);
            const list = fake.executables ?? [];
            return fake.executablesCaseInsensitive
                ? list.some((entry) => entry.toLowerCase() === candidate.toLowerCase())
                : list.includes(candidate);
        },
        realpath: (candidate) => {
            log('realpath', candidate);
            if (fake.realpathMissing) return undefined;
            for (const [search, replacement] of fake.realpath ?? []) {
                if (candidate.includes(search)) return candidate.replace(search, replacement);
            }
            return candidate;
        },
        readDir: (directory) => {
            log('readDir', directory);
            const entries = (fake.dirs ?? {})[directory];
            if (!entries) throw new Error('ENOENT');
            return entries;
        },
        resolveBundled: (specifier) => {
            log('resolveBundled', specifier);
            return (fake.bundled ?? {})[specifier];
        },
        resolveSymbolsLspBinary: () => {
            log('resolveSymbolsLspBinary');
            return fake.symbolsBinary ?? undefined;
        },
        resolveOnPath: (command) => {
            log('resolveOnPath', command);
            return (fake.onPath ?? {})[command];
        },
        runRustupWhich: (rootPath, timeoutMs) => {
            log('runRustupWhich', rootPath, String(timeoutMs));
            return fake.rustupWhich ?? undefined;
        },
        isRustupProxy: (candidate) => {
            log('isRustupProxy', candidate);
            return !!fake.rustupProxy;
        },
    };
    return Object.fromEntries(inject.map((name) => [name, fns[name]]));
}

const ALL_FS = ['exists', 'readJson', 'readFile', 'isExecutable', 'realpath', 'readDir', 'resolveBundled', 'resolveSymbolsLspBinary'];
const ALL = [...ALL_FS, 'resolveOnPath', 'runRustupWhich', 'isRustupProxy'];

const cases = [];
let preset;

function plainDeps(flavour, deps) {
    return {
        platform: flavour.platform,
        env: {},
        nodePath: flavour.node,
        homeDir: flavour.home,
        ...deps,
    };
}

/** Run one case and record it. `run(mod, deps)` returns the TS answer. */
function record(flavourName, mod, fn, args, spec, run, toExpected = (value) => value) {
    const flavour = FLAVOURS[flavourName];
    const calls = [];
    const inject = spec.inject ?? ALL;
    const deps = { ...plainDeps(flavour, spec.deps ?? {}), ...fakeDeps(spec.fake ?? {}, inject, calls) };
    if (deps.pathApi === 'win32') deps.pathApi = path.win32;
    if (deps.pathApi === 'posix') deps.pathApi = path.posix;
    let expected;
    try {
        const value = run(mod, deps);
        expected = { value: JSON.parse(JSON.stringify(toExpected(value) ?? null)) };
    } catch (error) {
        expected = { thrown: String(error && error.message) };
    }
    const depsRecord = { ...plainDeps(flavour, spec.deps ?? {}) };
    cases.push({ flavour: flavourName, fn, args, inject, fake: spec.fake ?? {}, deps: depsRecord, calls, expected });
}

function definitionOf(id, overrides = {}) {
    return { ...preset(id), ...overrides };
}

function generate(flavourName) {
    const flavour = FLAVOURS[flavourName];
    Object.defineProperty(process, 'platform', { value: flavour.platform, configurable: true });
    const realCwd = process.cwd;
    process.cwd = () => flavour.cwd;
    const realExecPath = process.execPath;
    process.execPath = flavour.node;
    const mod = load(flavour);
    preset = require('@plusplusoneplusplus/coc-native').languageServerPreset;
    const P = flavour.win32 ? path.win32 : path.posix;
    const roots = flavour.win32
        ? ['C:\\repos\\app', 'c:\\Repos\\My App\\\u9879\u76ee', '\\\\wsl$\\Ubuntu\\home\\u\\app', '\\\\wsl.localhost\\Ubuntu-22.04\\srv\\app', 'D:\\']
        : ['/repos/app', '/home/u/my repo/\u9879\u76ee', '/mnt/c/repos/app', '/Users/someone/app', '/'];

    const rec = (fn, args, spec, run, toExpected) => record(flavourName, mod, fn, args, spec, run, toExpected);

    // ---------------------------------------------------------- TypeScript
    for (const root of roots) {
        const nested = P.join(root, 'packages', 'web');
        const cli = P.join(root, 'node_modules', 'typescript-language-server', 'lib', 'cli.mjs');
        const manifest = P.join(root, 'node_modules', 'typescript', 'package.json');
        const tsserver = P.join(root, 'node_modules', 'typescript', 'lib', 'tsserver.js');
        const bundledRoot = flavour.win32 ? 'C:\\opt\\coc\\node_modules' : '/opt/coc/node_modules';
        const bCli = P.join(bundledRoot, 'typescript-language-server', 'lib', 'cli.mjs');
        const bManifest = P.join(bundledRoot, 'typescript', 'package.json');
        const bTsserver = P.join(bundledRoot, 'typescript', 'lib', 'tsserver.js');
        const bundled = { 'typescript-language-server/lib/cli.mjs': bCli, 'typescript/package.json': bManifest };
        const scenarios = [
            { exists: [cli, manifest, tsserver], json: { [manifest]: { version: '5.9.2' } } },
            { exists: [cli, manifest, tsserver], json: { [manifest]: { version: '5.6.0' } }, from: nested },
            { exists: [bCli, bManifest, bTsserver], json: { [bManifest]: { version: '5.4.0' } }, bundled },
            { exists: [] },
            { exists: [manifest, tsserver, bTsserver], json: { [manifest]: { version: '3.9.10' }, [bManifest]: { version: '5.9.2' } }, bundled },
            { exists: [manifest, tsserver], json: { [manifest]: { version: '4.7.9' } } },
            { exists: [manifest, tsserver, bTsserver], json: { [manifest]: { version: '4.7.0' }, [bManifest]: {} }, bundled },
            { exists: [manifest, bTsserver], json: { [manifest]: { version: '5.0.0' }, [bManifest]: { version: '5.1.0' } }, bundled },
            { exists: [manifest], json: { [manifest]: { version: '5.0.0' } } },
            { exists: [manifest, tsserver], json: { [manifest]: { version: '5.0.0-beta' } } },
            { exists: [manifest, tsserver], json: { [manifest]: { version: 5 } } },
            { exists: [manifest, tsserver], json: { [manifest]: ['5.0.0'] } },
            { exists: [manifest, tsserver], json: { [manifest]: { version: '' } } },
            { exists: [manifest, tsserver], json: { [manifest]: { version: '4.8' } } },
            { exists: [manifest, tsserver], readJsonThrows: [manifest] },
            { exists: [cli], bundled: { 'typescript-language-server/lib/cli.mjs': '' }, existsThrows: [P.join(root, 'node_modules', 'typescript', 'package.json')] },
            { exists: [], bundled: { 'typescript-language-server/lib/cli.mjs': bCli } },
        ];
        for (const [index, s] of scenarios.entries()) {
            for (const args of index === 0 || index === 3 ? [['--stdio'], [], ['--stdio', '--log-level', '4']] : [['--stdio']]) {
                const definition = definitionOf('typescript', { args });
                const fake = { exists: s.exists, json: s.json, bundled: s.bundled, readJsonThrows: s.readJsonThrows, existsThrows: s.existsThrows };
                const from = s.from ?? root;
                rec('resolveTypeScriptRuntime', { definition, rootPath: from }, { fake, inject: ['exists', 'readJson', 'resolveBundled'] },
                    (m, deps) => m.typescript.resolveTypeScriptRuntime(definition, from, deps));
            }
        }
    }
    const tsPath = flavour.win32 ? 'C:\\ws\\node_modules\\typescript\\lib\\tsserver.js' : '/ws/node_modules/typescript/lib/tsserver.js';
    for (const options of [undefined, {}, { tsserver: { path: '/mine/tsserver.js' } }, { tsserver: { path: '' }, other: 1 },
        { preferences: { quote: 'single' }, tsserver: { logVerbosity: 'off' }, z: [1, 2] }, [1], 'text', 5, null, { tsserver: 5 }, { tsserver: [] }]) {
        for (const tsserverPath of [tsPath, undefined, '']) {
            const definition = definitionOf('typescript', options === undefined ? {} : { initializationOptions: options });
            const runtime = { command: flavour.node, args: ['x'], server: 'bundled', typescript: 'bundled', tsserverPath, label: 'l', notes: [] };
            rec('applyTypeScriptRuntime', { options: definition.initializationOptions, tsserverPath }, { inject: [] },
                (m) => m.typescript.applyTypeScriptRuntime(definition, runtime),
                (value) => (value.initializationOptions === definition.initializationOptions ? null : value.initializationOptions));
        }
    }
    for (const [version, minimum] of [['5.0.0', '4.8.0'], ['4.8.0', '4.8.0'], ['4.7.99', '4.8.0'], ['4.8', '4.8.0'], ['4.8.0-dev', '4.8.0'],
        ['10.0.0', '9.9.9'], ['x.y', '0.0.1'], ['', '0'], ['4.08.0', '4.8.0'], [' 5 .1', '5.1'], ['-1.0', '0'], ['4.8.0.1', '4.8.0'], ['4.7.0.9', '4.7.1'], ['1e3.0', '2.0'], ['99999999999999999999', '1']]) {
        rec('isAtLeast', { version, minimum }, { inject: [] }, (m) => m.typescript.isAtLeast(version, minimum));
    }

    // -------------------------------------------------------------- Python
    for (const root of roots) {
        const pathApis = flavour.win32 ? [undefined, 'win32'] : [undefined, 'posix', 'win32'];
        for (const pathApi of pathApis) {
            const Q = pathApi === 'win32' ? path.win32 : pathApi === 'posix' ? path.posix : P;
            if (pathApi === 'win32' && !flavour.win32 && !/^[A-Za-z]:|^\\\\/.test(root)) continue;
            const server = Q.join(Q.resolve(root), 'node_modules', 'pyright', 'langserver.index.js');
            const bundledServer = flavour.win32 ? 'C:\\coc\\node_modules\\pyright\\langserver.index.js' : '/coc/node_modules/pyright/langserver.index.js';
            const nested = Q.join(root, 'packages', 'api');
            const scenarios = [
                { fake: { exists: [server] }, from: nested },
                { fake: { exists: [server], bundled: { 'pyright/langserver.index.js': bundledServer } } },
                { fake: { bundled: { 'pyright/langserver.index.js': bundledServer } } },
                { fake: { onPath: { 'pyright-langserver': flavour.win32 ? 'C:\\bin\\pyright-langserver.cmd' : '/usr/bin/pyright-langserver' } } },
                { fake: { onPath: { 'pyright-langserver': '' } } },
                { fake: {} },
                { fake: {}, inject: ['exists', 'resolveBundled'], deps: { env: { PATH: flavour.win32 ? 'C:\\no-such-coc-dir;D:\\nothing' : '/no-such-coc-dir:/nothing' } } },
                { fake: {}, inject: ['exists', 'resolveBundled'] },
            ];
            for (const [index, s] of scenarios.entries()) {
                for (const args of index === 1 ? [['--stdio'], [], ['--stdio', '-v']] : [['--stdio']]) {
                    const definition = definitionOf('python', { args });
                    const from = s.from ?? root;
                    rec('resolvePythonRuntime', { definition, rootPath: from },
                        { fake: s.fake, inject: s.inject ?? ['exists', 'resolveBundled', 'resolveOnPath'], deps: { pathApi, ...s.deps } },
                        (m, deps) => m.python.resolvePythonRuntime(definition, from, deps));
                }
            }
        }
    }
    const pyRoot = flavour.win32 ? 'C:\\repo' : '/repo';
    for (const platform of flavour.win32 ? ['win32', 'linux'] : ['linux', 'darwin', 'win32']) {
        const pathApi = platform === 'win32' ? 'win32' : 'posix';
        const Q = pathApi === 'win32' ? path.win32 : path.posix;
        const root = pathApi === 'win32' ? 'C:\\repo' : '/repo';
        const interp = (env) => (platform === 'win32' ? Q.join(root, env, 'Scripts', 'python.exe') : Q.join(root, env, 'bin', 'python'));
        for (const executables of [[interp('.venv'), interp('venv')], [interp('venv')], []]) {
            rec('resolvePythonInterpreter', { rootPath: root }, { fake: { executables }, inject: ['isExecutable'], deps: { pathApi, platform } },
                (m, deps) => m.python.resolvePythonInterpreter(root, deps));
            for (const settings of [undefined, {}, { python: { analysis: { typeCheckingMode: 'basic' } }, unrelated: { enabled: true } },
                { python: { pythonPath: '/explicit/python' } }, { python: 'x' }, { python: null }, [1], 'flat',
                { a: 1, python: { b: 2 }, c: 3 }]) {
                for (const rootPath of executables.length === 0 ? [root] : [root, undefined, '']) {
                    const definition = definitionOf('python', settings === undefined ? {} : { settings });
                    const runtime = { command: 'node', args: ['s'], origin: 'bundled', label: 'l' };
                    rec('applyPythonRuntime', { settings: definition.settings, rootPath }, { fake: { executables }, inject: ['isExecutable'], deps: { pathApi, platform } },
                        (m, deps) => m.python.applyPythonRuntime(definition, runtime, rootPath, deps),
                        (value) => (value.settings === definition.settings ? null : value.settings));
                }
            }
        }
    }
    void pyRoot;
    {
        const markers = preset('python').rootMarkers;
        for (const root of roots) {
            const project = P.join(root, 'packages', 'api');
            for (const marker of markers) {
                rec('resolvePythonServerRoot', { definition: preset('python'), workspaceRoot: root, relativePath: P.join('packages', 'api', 'src', 'main.py') },
                    { fake: { exists: [P.join(project, marker), P.join(P.resolve(root), 'pyproject.toml')] }, inject: ['exists', 'realpath'] },
                    (m, deps) => m.python.resolvePythonServerRoot(preset('python'), root, P.join('packages', 'api', 'src', 'main.py'), deps));
            }
            for (const [relativePath, fake] of [
                ['src/main.py', {}],
                ['../outside/main.py', { exists: [P.join(root, 'pyproject.toml')] }],
                ['./a/../b/c.py', { exists: [P.join(P.resolve(root), 'b', 'setup.py')] }],
                ['linked-project/src/main.py', { exists: [P.join(root, 'linked-project', 'pyproject.toml')], realpath: [[P.join(root, 'linked-project'), flavour.win32 ? 'E:\\outside' : '/outside/project']] }],
                ['linked-project/src/main.py', { exists: [P.join(root, 'linked-project', 'pyproject.toml')], realpathMissing: true }],
                ['main.py', { exists: [P.join(P.resolve(root), 'requirements.txt')] }],
                ['deep/er/x.py', { exists: [P.join(P.resolve(root), 'deep', 'pyproject.toml')], existsThrows: [P.join(P.resolve(root), 'deep', 'er', 'setup.py')] }],
            ]) {
                rec('resolvePythonServerRoot', { definition: preset('python'), workspaceRoot: root, relativePath }, { fake, inject: ['exists', 'realpath'] },
                    (m, deps) => m.python.resolvePythonServerRoot(preset('python'), root, relativePath, deps));
            }
        }
        if (!flavour.win32) {
            rec('resolvePythonServerRoot', { definition: preset('python'), workspaceRoot: 'C:\\Repos\\App', relativePath: 'packages\\api\\src\\main.py' },
                { fake: { exists: ['C:\\Repos\\App\\packages\\api\\pyproject.toml'], existsCaseInsensitive: true, realpath: [['C:\\Repos\\App', 'c:\\repos\\app']] }, inject: ['exists', 'realpath'], deps: { pathApi: 'win32' } },
                (m, deps) => m.python.resolvePythonServerRoot(preset('python'), 'C:\\Repos\\App', 'packages\\api\\src\\main.py', deps));
            rec('resolvePythonServerRoot', { definition: preset('python'), workspaceRoot: '/repo-link', relativePath: 'packages/api/src/main.py' },
                { fake: { exists: ['/repo-link/packages/api/pyproject.toml'], realpath: [['/repo-link', '/private/repo']] }, inject: ['exists', 'realpath'] },
                (m, deps) => m.python.resolvePythonServerRoot(preset('python'), '/repo-link', 'packages/api/src/main.py', deps));
        }
    }

    // ---------------------------------------------------------------- Rust
    const rustRoot = flavour.win32 ? 'C:\\repos\\rust-app' : '/repos/rust-app';
    const tc = (name) => P.join(flavour.win32 ? 'C:\\Users\\u' : '/home/u', '.rustup', 'toolchains', name, 'bin', flavour.win32 ? 'rust-analyzer.exe' : 'rust-analyzer');
    for (const rustupWhich of [tc('stable-x86_64-unknown-linux-gnu'), tc('nightly-2024-01-01-x86_64-pc-windows-msvc'), tc('beta'), tc('1.80.0-x86_64'),
        tc('stablex'), '/opt/rust-analyzer', 'C:/x/toolchains/nightly/bin/ra', '/a/toolchains//nightly/x', '/a/toolchains/nightly', '']) {
        for (const onPath of [undefined, '/usr/bin/rust-analyzer']) {
            for (const rustupProxy of [false, true]) {
                for (const args of [[], ['--log']]) {
                    const definition = definitionOf('rust', { args });
                    rec('resolveRustRuntime', { definition, rootPath: rustRoot },
                        { fake: { rustupWhich, onPath: onPath ? { 'rust-analyzer': onPath } : {}, rustupProxy }, inject: ['runRustupWhich', 'resolveOnPath', 'isRustupProxy'] },
                        (m, deps) => m.rust.resolveRustRuntime(definition, rustRoot, deps));
                }
            }
        }
    }
    rec('resolveRustRuntime', { definition: preset('rust'), rootPath: rustRoot },
        { fake: { rustupWhich: '' }, inject: ['runRustupWhich'], deps: { env: { PATH: flavour.win32 ? 'C:\\no-such-coc-dir' : '/no-such-coc-dir' } } },
        (m, deps) => m.rust.resolveRustRuntime(preset('rust'), rustRoot, deps));
    {
        const member = P.join(rustRoot, 'crates', 'member');
        const headers = ['[workspace]\nmembers = ["crates/member"]', '  [ workspace ]  # the workspace', '["workspace"]', "['workspace']", '[workspace.package]',
            'x = 1\r\n[workspace]\r\n', '[workspace] trailing', '[package]\nname = "x"', '\u00a0[workspace]\u3000', '[workspace]#c\u2028d', '[workspace]\r\r\n', '', '[workspace'];
        for (const header of headers) {
            const manifests = { [P.join(rustRoot, 'Cargo.toml')]: header, [P.join(member, 'Cargo.toml')]: '[package]\nname = "member"' };
            rec('resolveRustServerRoot', { definition: preset('rust'), workspaceRoot: rustRoot, relativePath: 'crates/member/src/lib.rs' },
                { fake: { exists: Object.keys(manifests), files: manifests }, inject: ['exists', 'readFile'] },
                (m, deps) => m.rust.resolveRustServerRoot(preset('rust'), rustRoot, 'crates/member/src/lib.rs', deps));
        }
        const nestedWs = { [P.join(rustRoot, 'Cargo.toml')]: '[workspace]', [P.join(rustRoot, 'crates', 'Cargo.toml')]: '[workspace]', [P.join(member, 'Cargo.toml')]: '[package]' };
        for (const [relativePath, fake] of [
            ['crates/member/src/lib.rs', { exists: Object.keys(nestedWs), files: nestedWs }],
            ['\u72ec\u7acb-crate\\src\\lib.rs', { exists: [P.join(rustRoot, '\u72ec\u7acb-crate', 'Cargo.toml')], files: { [P.join(rustRoot, '\u72ec\u7acb-crate', 'Cargo.toml')]: '[package]' } }],
            ['crate/src/lib.rs', { exists: [P.join(rustRoot, 'crate', 'Cargo.toml')], readFileThrows: [P.join(rustRoot, 'crate', 'Cargo.toml')] }],
            ['crate/src/lib.rs', { exists: [P.join(rustRoot, 'crate', 'Cargo.toml')] }],
            ['../escape/src/lib.rs', { exists: [P.join(rustRoot, 'Cargo.toml')], files: { [P.join(rustRoot, 'Cargo.toml')]: '[workspace]' } }],
            ['src/lib.rs', {}],
            ['src/lib.rs', { existsThrows: [P.join(rustRoot, 'src', 'Cargo.toml')] }],
        ]) {
            rec('resolveRustServerRoot', { definition: preset('rust'), workspaceRoot: rustRoot, relativePath }, { fake, inject: ['exists', 'readFile'] },
                (m, deps) => m.rust.resolveRustServerRoot(preset('rust'), rustRoot, relativePath, deps));
        }
    }
    for (const platform of ['linux', 'darwin', 'win32']) {
        const Q = platform === 'win32' ? path.win32 : path.posix;
        const dirs = platform === 'win32' ? ['C:\\tools', '"C:\\Program Files\\LLVM\\bin"', '', ' C:\\spaced ', 'D:\\more'] : ['/first', '/second', '', ' /spaced ', '"/quoted dir"'];
        const pathValue = dirs.join(Q.delimiter);
        for (const command of ['rust-analyzer', 'tool.exe', 'npm']) {
            const all = [];
            for (const dir of dirs) {
                const trimmed = dir.trim().replace(/^"(.*)"$/, '$1');
                if (!trimmed) continue;
                for (const ext of ['', '.exe', '.cmd', '.com']) all.push(Q.resolve(trimmed, command + ext));
            }
            for (const executables of [[], [all[all.length - 1]], all.filter((c) => c.endsWith('.cmd') || c.endsWith('.exe'))]) {
                for (const env of [{ PATH: pathValue }, { PATH: pathValue, PATHEXT: '.CMD;.EXE' }, { PATH: pathValue, PATHEXT: '' }, { PATH: '' }, {}]) {
                    rec('findExecutableOnPath', { command }, { fake: { executables }, inject: ['isExecutable'], deps: { platform, env } },
                        (m, deps) => m.rust.findExecutableOnPath(command, deps));
                }
            }
        }
    }

    // -------------------------------------------------------------- clangd
    for (const platform of ['linux', 'darwin', 'win32', 'freebsd']) {
        const scenarios = [
            { onPath: { clangd: '/usr/bin/clangd' } },
            { executables: ['/opt/homebrew/opt/llvm/bin/clangd', '/usr/local/opt/llvm/bin/clangd'] },
            { executables: ['/usr/local/opt/llvm/bin/clangd'] },
            { executables: ['C:\\Program Files (x86)\\LLVM\\bin\\clangd.exe'], env: { ProgramFiles: 'C:\\Program Files', 'ProgramFiles(x86)': 'C:\\Program Files (x86)' } },
            { executables: ['C:\\Program Files\\LLVM\\bin\\clangd.exe'], env: { ProgramFiles: 'C:\\Program Files' } },
            { executables: [], env: { ProgramFiles: '' } },
            { dirs: { '/usr/lib': ['llvm-9', 'llvm-17', 'x86_64-linux-gnu', 'llvm-15', 'llvm-', 'llvm-1a', 'llvm-17'] }, executables: ['/usr/lib/llvm-15/bin/clangd', '/usr/lib/llvm-9/bin/clangd'] },
            { dirs: { '/usr/lib': ['llvm-9'] }, executables: [] },
            { executables: ['/usr/lib/llvm-15/bin/clangd'] },
            {},
        ];
        for (const s of scenarios) {
            for (const args of [['--background-index=false'], []]) {
                const definition = definitionOf('clangd', { args });
                rec('resolveClangdRuntime', { definition },
                    { fake: { onPath: s.onPath ?? {}, executables: s.executables, dirs: s.dirs }, inject: ['resolveOnPath', 'isExecutable', 'readDir'], deps: { platform, env: s.env ?? {} } },
                    (m, deps) => m.clangd.resolveClangdRuntime(definition, deps));
            }
        }
        rec('clangdInstallCommand', { platform }, { inject: [] }, (m) => m.clangd.clangdInstallCommand(platform));
    }
    for (const root of roots) {
        for (const [relativePath, exists] of [['src/a.cpp', [P.join(P.resolve(root), 'compile_commands.json')]], ['src/a.cpp', [P.join(P.resolve(root), 'src', '.clangd')]], ['../x.cpp', []], ['a/b/c.cpp', []]]) {
            rec('resolveClangdServerRoot', { workspaceRoot: root, relativePath }, { fake: { exists }, inject: ['exists'] },
                (m, deps) => m.clangd.resolveClangdServerRoot(preset('clangd'), root, relativePath, deps));
        }
    }

    // ------------------------------------------------------------- symbols
    const dataDir = flavour.win32 ? 'C:\\Users\\u\\.coc' : '/home/u/.coc';
    for (const symbolsBinary of [flavour.win32 ? 'C:\\coc\\coc-symbols-lsp.exe' : '/coc/coc-symbols-lsp', '', undefined]) {
        for (const extra of [{ dataDir, workspaceId: 'ws-1' }, { dataDir }, { workspaceId: 'ws-1' }, {}, { dataDir: '', workspaceId: 'w' }]) {
            for (const args of [[], ['--database', 'mine.sqlite']]) {
                const definition = definitionOf('coc-symbols', { args });
                rec('resolveSymbolsRuntime', { definition }, { fake: { symbolsBinary }, inject: ['resolveSymbolsLspBinary'], deps: extra },
                    (m, deps) => m.symbols.resolveSymbolsRuntime(definition, deps));
            }
        }
    }
    for (const id of ['ws-1', 'a b']) {
        rec('symbolIndexDatabasePath', { dataDir, workspaceId: id }, { inject: [], deps: { workspaceId: id } }, (m) => m.symbols.symbolIndexDatabasePath(dataDir, id));
    }

    // ----------------------------------------------------------- toolchain
    const toolchainIds = ['go', 'csharp', 'java', 'kotlin', 'swift', 'ruby', 'php', 'shell', 'yaml', 'lua', 'terraform', 'zig'];
    for (const id of [...toolchainIds, 'typescript', 'rust', 'clangd']) {
        for (const overrides of [{}, { command: '/opt/custom/x' }, { builtIn: false }, { builtIn: undefined }, { id: 'my-' + id }]) {
            const definition = definitionOf(id, overrides);
            rec('claimsToolchain', { definition }, { inject: [] }, (m) => m.toolchain.claimsToolchain(definition));
        }
    }
    for (const platform of ['linux', 'darwin', 'win32']) {
        const Q = platform === 'win32' ? path.win32 : path.posix;
        const home = platform === 'win32' ? 'C:\\Users\\someone' : platform === 'darwin' ? '/Users/someone' : '/home/someone';
        const appdata = 'C:\\Users\\someone\\AppData\\Roaming';
        for (const id of toolchainIds) {
            const definition = preset(id);
            const cmd = definition.command;
            const variants = [
                { fake: { onPath: { [cmd]: platform === 'win32' ? `C:\\bin\\${cmd}.exe` : `/usr/bin/${cmd}` } } },
                { fake: {} },
                { fake: {}, env: { PATHEXT: '.EXE;.CMD', APPDATA: appdata, GOPATH: platform === 'win32' ? 'C:\\go1;C:\\go2' : '/work/go:/other', GOBIN: platform === 'win32' ? 'C:\\gobin' : '/gobin' } },
                { fake: { executablesAll: true }, env: { GOPATH: platform === 'win32' ? 'C:\\work\\go' : '/work/go', APPDATA: appdata } },
                { fake: { executablesAll: true }, env: { GOBIN: '', GOPATH: '' } },
                { fake: { executablesAll: true }, dataDir: true },
                { fake: { executablesAll: true }, env: { PATH: platform === 'win32' ? 'C:\\no;C:\\tools' : '/no:/tools' }, noOnPath: true },
            ];
            for (const v of variants) {
                const env = v.env ?? {};
                const deps = { platform, env, homeDir: home, nodePath: platform === 'win32' ? 'C:\\node\\node.exe' : '/usr/bin/node' };
                if (v.dataDir) deps.dataDir = dataDir;
                // Every candidate any step could probe, so "all executable" is a fixed list.
                const candidates = [];
                const addDirs = (dirs) => {
                    for (const dir of dirs) for (const ext of platform === 'win32' ? ['.exe', '.cmd'] : ['']) candidates.push(Q.resolve(dir, cmd + ext));
                };
                if (v.fake.executablesAll) {
                    addDirs([Q.join(home, 'go', 'bin'), Q.join(home, '.dotnet', 'tools'), Q.join(home, '.rbenv', 'shims'), Q.join(home, '.npm-global', 'bin'), Q.join(appdata, 'npm'),
                        '/opt/homebrew/bin', '/usr/local/bin', Q.join('/work/go', 'bin'), Q.join('C:\\work\\go', 'bin'), 'C:\\tools', '/tools']);
                    if (v.dataDir) addDirs(mod.installer.managedServerDirs(dataDir, id));
                }
                const fake = { onPath: v.fake.onPath ?? {}, executables: v.fake.executablesAll ? candidates : [], files: {} };
                const inject = v.noOnPath ? ['isExecutable', 'readFile'] : ['resolveOnPath', 'isExecutable', 'readFile'];
                rec('resolveToolchainRuntime', { definition }, { fake, inject, deps },
                    (m, d) => m.toolchain.resolveToolchainRuntime(definition, d));
            }
        }
    }
    {
        const shim = 'C:\\Users\\someone\\AppData\\Roaming\\npm\\bash-language-server.cmd';
        const manifest = path.win32.join('C:\\Users\\someone\\AppData\\Roaming\\npm', 'node_modules', 'bash-language-server', 'package.json');
        const managedShim = path.win32.join('C:\\coc\\language-servers\\yaml', 'node_modules', '.bin', 'yaml-language-server.cmd');
        const managedManifest = path.win32.join('C:\\coc\\language-servers\\yaml', 'node_modules', 'yaml-language-server', 'package.json');
        for (const [id, onPath, files] of [
            ['shell', shim, { [manifest]: JSON.stringify({ bin: { 'bash-language-server': './out/cli.js' } }) }],
            ['shell', shim, { [manifest]: JSON.stringify({ bin: './cli.js' }) }],
            ['shell', shim.replace('.cmd', '.BAT'), { [manifest]: JSON.stringify({ bin: { other: 'x.js' } }) }],
            ['shell', shim, { [manifest]: '{not json' }],
            ['shell', shim, { [manifest]: 'null' }],
            ['shell', shim, { [manifest]: '' }],
            ['shell', shim, {}],
            ['yaml', managedShim, { [managedManifest]: JSON.stringify({ bin: { 'yaml-language-server': './bin/yaml-language-server' } }) }],
            ['go', 'C:\\go\\bin\\gopls.cmd', {}],
            ['shell', 'C:\\x\\bash-language-server.exe', {}],
        ]) {
            for (const platform of ['win32', 'linux']) {
                const definition = preset(id);
                rec('resolveToolchainRuntime', { definition }, { fake: { onPath: { [definition.command]: onPath }, files }, inject: ['resolveOnPath', 'readFile'], deps: { platform, nodePath: 'C:\\node\\node.exe' } },
                    (m, d) => m.toolchain.resolveToolchainRuntime(definition, d));
            }
        }
        const read = (bin) => ({ '/g/bin/node_modules/tool/package.json': JSON.stringify({ bin }), '/g/node_modules/pkg/package.json': JSON.stringify({ bin }),
            '/g/node_modules/@scope/pkg/package.json': JSON.stringify({ bin }), 'C:\\g\\node_modules\\pkg\\package.json': JSON.stringify({ bin }), '/g/node_modules/pkg/.bin/../package.json': '' });
        for (const [shimPath, pkg, binName, pathApi, bin] of [
            ['/g/bin/tool', 'tool', 'tool', 'posix', 'cli.js'],
            ['/g/tool', 'pkg', 'tool', 'posix', { other: 'a.js', tool: 'b.js' }],
            ['/g/tool', 'pkg', 'tool', 'posix', { other: 'a.js' }],
            ['/g/tool', '@scope/pkg', 'tool', 'posix', { tool: '/abs.js' }],
            ['/g/node_modules/.bin/tool', 'pkg', 'tool', 'posix', { tool: 'x/../y.js' }],
            ['C:\\g\\tool.cmd', 'pkg', 'tool', 'win32', { tool: './bin/tool' }],
            ['C:\\g\\tool.cmd', 'pkg', '0', 'win32', ['first.js']],
            ['/g/tool', 'pkg', 'tool', 'posix', ''],
            ['/g/tool', 'pkg', 'tool', 'posix', 5],
        ]) {
            rec('npmEntryPoint', { shim: shimPath, npmPackage: pkg, binName, pathApi }, { fake: { files: read(bin) }, inject: ['readFile'] },
                (m, deps) => m.toolchain.npmEntryPoint(shimPath, pkg, binName, pathApi === 'win32' ? path.win32 : path.posix, deps.readFile));
        }
    }

    // ----------------------------------------------------------- installer
    for (const id of ['go', 'csharp', 'ruby', 'php', 'shell', 'yaml', 'java', 'x']) {
        rec('managedServerRoot', { dataDir, definitionId: id }, { inject: [] }, (m) => m.installer.managedServerRoot(dataDir, id));
        rec('managedServerDirs', { dataDir, definitionId: id }, { inject: [] }, (m) => m.installer.managedServerDirs(dataDir, id));
        for (const platform of ['linux', 'darwin', 'win32']) {
            const root = platform === 'win32' ? 'C:\\data\\ls\\' + id : '/data/language-servers/' + id;
            for (const tools of [
                { npm: '/usr/bin/npm', go: '/usr/bin/go', dotnet: '/usr/bin/dotnet', gem: '/usr/bin/gem' },
                { npm: 'C:\\node\\npm.cmd', go: 'C:\\Go\\bin\\go.exe', dotnet: 'C:\\dotnet\\dotnet.exe', gem: 'C:\\Ruby\\bin\\gem.cmd' },
                { npm: 'C:\\node\\npm.CMD', gem: 'C:\\Ruby\\bin\\gem.exe' },
                {},
            ]) {
                for (const exists of [[path.win32.join('C:\\node', 'node_modules', 'npm', 'bin', 'npm-cli.js')], []]) {
                    rec('buildInstallCommand', { definitionId: id, root },
                        { fake: { onPath: tools, exists }, inject: ['resolveOnPath', 'exists'], deps: { platform, env: { HOME: '/h', GOBIN: 'old' }, nodePath: 'C:\\node\\node.exe' } },
                        (m, deps) => m.installer.buildInstallCommand(id, root, deps),
                        (value) => value && { command: value.command, args: value.args, envAdd: Object.entries(value.env).filter(([k, v]) => ({ HOME: '/h', GOBIN: 'old' })[k] !== v) });
                }
            }
        }
    }
    for (const tools of [{ npm: '/usr/bin/npm' }, {}, { go: '/g', dotnet: '/d', gem: '/r', npm: '/n' }]) {
        rec('installableDefinitionIds', {}, { fake: { onPath: tools }, inject: ['resolveOnPath'], deps: { platform: 'linux' } },
            (m, deps) => m.installer.installableDefinitionIds(deps));
    }
}

/** Install outcomes that need no process: the texts `installLanguageServer` reports. */
async function generateInstallTexts() {
    const flavour = FLAVOURS.posix;
    Object.defineProperty(process, 'platform', { value: 'linux', configurable: true });
    const mod = load(flavour);
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'coc-lsp-golden-'));
    try {
        for (const [code, output] of [[1, 'line 1\nnetwork unreachable'], [null, ''], [2, '  \n a \r\n b\n c\n d\n e\n f\n\n'], [0.5, 'x'], [-1, '\r\n'], [127, 'one'], [1, 'a\rb\nc']]) {
            const result = await mod.installer.installLanguageServer(tmp, 'go', {
                platform: 'linux',
                env: {},
                resolveOnPath: () => '/usr/bin/go',
                run: async () => ({ code: code === 0 ? 0 : code, output }),
            });
            cases.push({ flavour: 'posix', fn: 'installFailureMessage', args: { code, output }, inject: [], fake: {}, deps: {}, calls: [],
                expected: { value: result.ok ? null : result.message } });
        }
        for (const [id, tools] of [['java', {}], ['csharp', {}], ['yaml', {}], ['ruby', { gem: 'C:\\r\\gem.cmd' }]]) {
            const result = await mod.installer.installLanguageServer(tmp, id, { platform: id === 'ruby' ? 'win32' : 'linux', env: {}, resolveOnPath: (c) => tools[c] });
            cases.push({ flavour: 'posix', fn: 'planInstall', args: { definitionId: id, dataDir: '/data' }, inject: ['resolveOnPath'], fake: { onPath: tools },
                deps: { platform: id === 'ruby' ? 'win32' : 'linux', env: {} }, calls: [], expected: { value: { kind: result.reason, message: result.message } } });
        }
    } finally {
        fs.rmSync(tmp, { recursive: true, force: true });
    }
}

function generatePrepare(flavourName) {
    const flavour = FLAVOURS[flavourName];
    Object.defineProperty(process, 'platform', { value: flavour.platform, configurable: true });
    process.cwd = () => flavour.cwd;
    const mod = load(flavour);
    const P = flavour.win32 ? path.win32 : path.posix;
    const root = flavour.win32 ? 'C:\\repos\\app' : '/repos/app';
    const fake = {
        exists: [P.join(root, 'node_modules', 'typescript', 'package.json'), P.join(root, 'node_modules', 'typescript', 'lib', 'tsserver.js'), P.join(root, 'Cargo.toml'), P.join(root, 'pkg', 'pyproject.toml')],
        json: { [P.join(root, 'node_modules', 'typescript', 'package.json')]: { version: '5.9.2' } },
        files: { [P.join(root, 'Cargo.toml')]: '[workspace]' },
        bundled: { 'typescript-language-server/lib/cli.mjs': P.join(root, 'b', 'cli.mjs'), 'pyright/langserver.index.js': P.join(root, 'b', 'pyright.js') },
        executables: [P.join(root, '.venv', flavour.win32 ? 'Scripts' : 'bin', flavour.win32 ? 'python.exe' : 'python')],
        onPath: { clangd: '/usr/bin/clangd', gopls: '/usr/bin/gopls' },
        rustupWhich: P.join('/r', 'toolchains', 'stable-x', 'bin', 'rust-analyzer'),
        symbolsBinary: P.join(root, 'b', 'coc-symbols-lsp'),
    };
    const definitions = [
        preset('typescript'),
        { ...preset('typescript'), initializationOptions: { preferences: { a: 1 } } },
        { ...preset('typescript'), initializationOptions: { tsserver: { path: '/mine' } } },
        preset('rust'),
        preset('python'),
        { ...preset('python'), settings: { python: { pythonPath: '/explicit' } } },
        preset('clangd'),
        preset('coc-symbols'),
        preset('go'),
        preset('yaml'),
        preset('java'),
        { ...preset('python'), command: '/custom/python-lsp', args: ['serve'] },
        { ...preset('python'), id: 'custom-python', builtIn: false },
        { ...preset('rust'), command: 'custom-rust-server' },
        { ...preset('typescript'), builtIn: undefined },
        { id: 'custom', displayName: 'Custom', languageIds: ['x'], filePatterns: ['**/*.x'], command: 'x-lsp', args: [], rootMarkers: ['x.json'] },
    ];
    const kinds = { typescript: 'typescript', rust: 'rust', python: 'python', 'coc-symbols': 'coc-symbols', clangd: 'clangd' };
    for (const definition of definitions) {
        for (const deps of [{}, { dataDir: flavour.win32 ? 'C:\\d' : '/d', workspaceId: 'ws', env: { PATH: flavour.win32 ? 'C:\\nope' : '/nope' } }]) {
            record(flavourName, mod, 'prepareDefinitionForRoot', { definition, rootPath: root }, { fake, inject: ALL, deps },
                (m, d) => m.adapters.prepareDefinitionForRoot(definition, root, d),
                (prepared) => {
                    if (prepared.runtimeLabel === undefined) return null;
                    const out = { adapter: kinds[definition.id] ?? 'toolchain', command: prepared.definition.command, args: prepared.definition.args };
                    if (prepared.definition.initializationOptions !== definition.initializationOptions) out.initializationOptions = prepared.definition.initializationOptions;
                    if (prepared.definition.settings !== definition.settings) out.settings = prepared.definition.settings;
                    out.runtimeLabel = prepared.runtimeLabel;
                    out.commandLabel = prepared.commandLabel;
                    if (prepared.notes !== undefined) out.notes = prepared.notes;
                    if (prepared.recoveryCommand !== undefined) out.recoveryCommand = prepared.recoveryCommand;
                    return out;
                });
        }
        for (const relativePath of ['pkg/src/main.py', 'crates/a/src/lib.rs', 'src/x.cpp', '../out.ts']) {
            record(flavourName, mod, 'resolveDefinitionRoot', { definition, workspaceRoot: root, relativePath }, { fake, inject: ALL },
                (m, d) => m.adapters.resolveDefinitionRoot(definition, root, relativePath, d));
        }
    }
}

/** The configuration file's rules and the external-source texts. */
function generateConfig(flavourName) {
    // The files live on this machine, so `path` stays POSIX; search paths
    // read `process.platform` when validated.
    const flavour = FLAVOURS[flavourName];
    Object.defineProperty(process, 'platform', { value: flavour.platform, configurable: true });
    const mod = load(FLAVOURS.posix);
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'coc-lsp-golden-'));
    const win32 = flavour.win32;
    const label = 'DATA/language-servers.json';
    const scrub = (value) => JSON.parse(JSON.stringify(value).split(JSON.stringify(path.join(tmp, 'repos', 'ws', 'language-servers.json')).slice(1, -1)).join(label));
    const custom = { id: 'my-lsp', displayName: 'Mine', languageIds: ['x'], filePatterns: ['**/*.x'], command: 'my-lsp', args: ['--stdio'], rootMarkers: [] };
    const push = (fn, args, value) => cases.push({ flavour: flavourName, fn, args, inject: [], fake: {}, deps: {}, calls: [], expected: { value: JSON.parse(JSON.stringify(value ?? null)) } });
    try {
        const parsedValues = [
            {}, [], null, 5, 'text', { definitions: [custom] }, { definitions: [custom, custom] }, { definitions: 'x' },
            { definitions: [{ ...custom, command: 'rm -rf /;' }, { id: 'Bad Id' }] }, { definitions: [{ ...preset('go'), command: '/opt/gopls' }] },
            { searchPaths: ['/usr/local/bin', '~/bin', 'relative', 'C:\\Tools', '', 5, '/usr/local/bin '] }, { searchPaths: 'x' },
            { disabled: ['go', 'go', 'Bad', 'yaml', 7, 'a.b_c-d', '-x', ''] }, { disabled: 'go' }, { disabled: [] }, { searchPaths: [] },
            { definitions: [custom], searchPaths: ['/opt/bin'], disabled: ['typescript'], extra: true },
            { disabled: ['zig'], definitions: [], searchPaths: ['~'] },
        ];
        for (const parsed of parsedValues) {
            fs.mkdirSync(path.join(tmp, 'repos', 'ws'), { recursive: true });
            fs.writeFileSync(path.join(tmp, 'repos', 'ws', 'language-servers.json'), JSON.stringify(parsed));
            push('normalizeConfig', { parsedText: JSON.stringify(parsed), filePath: label, win32 }, scrub(mod.repository.readLanguageServerConfigWithStatus(tmp, 'ws')));
            if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
                const result = mod.repository.writeLanguageServerConfig(tmp, 'ws', parsed);
                push('validateConfigWrite', { definitions: parsed.definitions ?? [], searchPaths: parsed.searchPaths ?? [], disabled: parsed.disabled ?? [], win32 }, result);
            }
        }
        for (const raw of [['go'], ['go', 'go'], [1, 'x', 'X'], 'go', null, [], ['a', '.b', '9z', 'ü']]) {
            push('validateDisabledIds', { rawText: JSON.stringify(raw) }, mod.repository.validateDisabledIds(raw));
        }
    } finally {
        fs.rmSync(tmp, { recursive: true, force: true });
    }
    for (const reason of ['unknown-resource', 'expired', 'moved', 'not-a-file', 'too-large', 'binary', 'read-failed', 'cancelled', 'other']) {
        push('describeExternalSourceFailure', { reason }, mod.external.describeExternalSourceFailure(reason));
    }
    const contents = ['', 'one line', 'a\nb\r\nlast \u00fc\ud83d\ude00', 'trailing\n'];
    const states = [
        {},
        { capabilities: {} },
        { capabilities: { semanticTokensProvider: { full: true, range: true } } },
        { capabilities: { semanticTokensProvider: { full: { delta: true } } } },
        { capabilities: { semanticTokensProvider: { range: true } } },
        { capabilities: { semanticTokensProvider: { full: false, range: false } } },
        { capabilities: { semanticTokensProvider: true } },
        { capabilities: { semanticTokensProvider: [] } },
        { capabilities: { semanticTokensProvider: { range: [] } } },
        { capabilities: { semanticTokensProvider: { range: true } }, dynamicRegistrations: [{ method: 'textDocument/semanticTokens', registerOptions: { full: true } }] },
        { dynamicRegistrations: [{ method: 'textDocument/semanticTokens', registerOptions: { range: {} } }, { method: 'other', registerOptions: { full: true } }] },
        { dynamicRegistrations: [{ method: 'textDocument/semanticTokens' }, { method: 'textDocument/semanticTokens', registerOptions: 'x' }] },
        { capabilities: { semanticTokensProvider: null }, dynamicRegistrations: [] },
    ];
    for (const state of states) {
        for (const content of contents) {
            push('externalSemanticTokensRequest', { ...state, content }, mod.external.externalSemanticTokensRequest(state, content));
        }
    }
}

(async () => {
    for (const name of ['posix', 'win32']) {
        generate(name);
        generatePrepare(name);
        generateConfig(name);
    }
    await generateInstallTexts();
    const golden = { flavours: FLAVOURS, cases };
    // One case per line keeps regenerations reviewable.
    const lines = cases.map((entry) => JSON.stringify(entry));
    fs.writeFileSync(out, `{"flavours":${JSON.stringify(golden.flavours)},"cases":[\n${lines.join(',\n')}\n]}\n`);
    console.log(`wrote ${cases.length} cases`);
})();

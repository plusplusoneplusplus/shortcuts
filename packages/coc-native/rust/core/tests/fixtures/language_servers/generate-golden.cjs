// Generates golden.json from the TypeScript language-server definition logic
// this module replaced (packages/coc/src/server/language-servers/{file-match,
// selection,presets,definition-schema,search-paths,detection}.ts before the
// Rust port, commit 19cbacf6d7). Compile those files to CommonJS and run:
//   tsc --outDir <dist> --module commonjs --target es2022 --esModuleInterop \
//       --skipLibCheck <the six files> types.ts
//   NODE_PATH=packages/coc/node_modules:node_modules node generate-golden.cjs golden.json <dist>
// tests/language_servers.rs replays every case against the Rust core and
// compares JSON text byte for byte; packages/coc-native/test/
// language-servers-boundary.test.ts replays it through the TS wrapper.
const fs = require('fs');
const os = require('os');
const path = require('path');

const out = path.resolve(process.argv[2]);
const D = path.resolve(process.argv[3]);
const fm = require(`${D}/file-match.js`);
const sel = require(`${D}/selection.js`);
const presets = require(`${D}/presets.js`);
const schema = require(`${D}/definition-schema.js`);
const sp = require(`${D}/search-paths.js`);
const det = require(`${D}/detection.js`);

const golden = {};

// ---------------------------------------------------------------- file match
const paths = [
    'src/main.ts', 'main.ts', 'src\\app\\main.ts', './src/main.ts', '/src/main.ts', 'src//app///main.ts',
    'SRC.\\SHARED.TXT. ', 'src/nested/../../secrets', '', '.', './', '//', '\\\\server\\share\\a.rs', '.\\a.ts',
    'src/main.TS', 'src\\main.tsx', 'src/.gitignore', 'src/Makefile', 'a/b.test.ts', 'a/.b.c', 'a.b/c',
    'src/App.tsx', 'src/App.css', 'srcXts', 'packages/coc/src/main.ts', 'other/src/main.ts', 'a.spec.ts',
    'src/a.spec.ts', 'x/y/z/deep.rs', 'lib.rs', 'Cargo.toml', 'notebook.ipynb', 'src/types.pyi', 'a/b/c.c++',
    'include/widget.h', 'src/kernel.cu', 'src/view.mm', 'v.M', 'a/ü.ts', 'a/😀.ts', 'a/😀', 'line\nbreak.ts',
    'a b/c d.ts', 'a/b.', 'a/.', 'a/..', 'trailing/', '\\leading.ts', 'a/(x).ts', 'a/[x].ts', 'a/$x.ts', 'a/{x}.ts',
    'a/x+y.ts', 'a/x|y.ts', 'a/x^y.ts', 'q/a.tsx', 'a.TSX', 'build/out/x.js', 'a/b/c/d/e.rs',
];
golden.normalize = paths.map(p => ({ input: p, out: fm.normalizeRelativePath(p) }));
golden.extension = paths.map(p => ({ input: p, out: fm.fileExtension(p) }));

const patterns = [
    '**/*.ts', '*.ts', '**/*.{ts,tsx}', 'packages/**/*.ts', '**/*.test.ts', '**/*.spec.ts', '**', '*', '?',
    '**/?.ts', 'src/**', 'src/**/main.ts', '**/main.ts', 'main.ts', '**/*.{ts,tsx,mts,cts,js,jsx,mjs,cjs}',
    '**/*.{c,cc,cpp,cxx,c++,h,hh,hpp,hxx,h++,inl,ipp,cu,cuh,m,mm}', '**/*.rs', '{a,b', 'a}', '{a,{b,c}}.ts',
    '**/(x).ts', '**/[x].ts', '**/$x.ts', '**/{x}.ts', '**/x+y.ts', '**/x|y.ts', '**/x^y.ts', '**/*.{}', '{}',
    '{,src/}*.ts', '**/**/*.ts', 'a/**b/*.ts', '***.ts', '**/.*', '**/😀.ts', '**/?.ts', '**/*', 'src\\*.ts',
    '**/*.TS', '**/line\nbreak.ts', '**/a b/*.ts', '**/*.{ts', 'x{y}', '{a}{b}', '**/x.{t?,j*}',
];
golden.match = [];
for (const pattern of patterns) {
    for (const p of paths) golden.match.push({ pattern, path: p, out: fm.matchesPattern(pattern, p) });
}
golden.specificity = patterns.map(p => ({ pattern: p, out: fm.patternSpecificity(p) }));
const patternSets = [
    ['**/*.ts', '**/*.test.ts'], ['**/*.test.ts', '**/*.ts'], ['**/*.ts'], [], ['**/*.ts', 'src/**'],
    ['src/**', '**/*.ts'], ['**/*.{ts,tsx}', '**/*.tsx', '*.tsx'], ['**', '*', '?'],
];
golden.best = [];
for (const patternsSet of patternSets) {
    for (const p of paths) {
        const best = fm.bestMatchingPattern(patternsSet, p);
        golden.best.push({ patterns: patternsSet, path: p, out: best === undefined ? null : best });
    }
}

// ------------------------------------------------------------------ selection
function def(overrides) {
    return {
        id: 'test', displayName: 'Test', languageIds: ['plaintext'], filePatterns: ['**/*.txt'],
        command: 'test-language-server', args: [], rootMarkers: [], ...overrides,
    };
}
const candidateSets = [
    [def({ id: 'ts', filePatterns: ['**/*.ts'] })],
    [def({ id: 'low', filePatterns: ['**/*.ts'], priority: 1 }), def({ id: 'narrow', filePatterns: ['**/*.spec.ts'], priority: 5 }),
        def({ id: 'disabled', filePatterns: ['**/*.ts'], priority: 10 }), def({ id: 'high', filePatterns: ['**/*.ts'], priority: 5 })],
    [def({ id: 'bbb', filePatterns: ['**/*.ts'] }), def({ id: 'aaa', filePatterns: ['**/*.ts'] })],
    [def({ id: 'broad', filePatterns: ['**/*.ts'] }), def({ id: 'narrow', filePatterns: ['**/*.spec.ts'] })],
    [def({ id: 'B', filePatterns: ['**'] }), def({ id: 'a', filePatterns: ['**'] }), def({ id: '_', filePatterns: ['**'] }),
        def({ id: 'é', filePatterns: ['**'] }), def({ id: '😀', filePatterns: ['**'] }), def({ id: '\uffff', filePatterns: ['**'] })],
    [def({ id: 'neg', filePatterns: ['**/*.ts'], priority: -3 }), def({ id: 'frac', filePatterns: ['**/*.ts'], priority: 0.5 }),
        def({ id: 'none', filePatterns: ['**/*.ts', 'src/**/*.ts'] }), def({ id: 'dup', filePatterns: ['src/**'] }),
        def({ id: 'dup', filePatterns: ['**/*.ts'] })],
    [def({ id: 'empty', filePatterns: [] }), def({ id: 'any', filePatterns: ['*'] })],
    presets.mergeWithBuiltIns([]),
];
const selectPaths = ['src/main.ts', 'src/a.spec.ts', 'README.md', 'main.ts', 'src/main.cpp', 'x.rs', 'q.py', 'a.yml', 'a', ''];
golden.selectFile = [];
for (const definitions of candidateSets) {
    for (const p of selectPaths) {
        golden.selectFile.push({
            candidates: definitions.map(d => ({ id: d.id, filePatterns: d.filePatterns, priority: d.priority })),
            path: p,
            out: sel.selectDefinitionsForFile(definitions, p).map(d => definitions.indexOf(d)),
        });
    }
}
golden.selectWorkspace = candidateSets.map(definitions => ({
    candidates: definitions.map(d => ({ id: d.id, filePatterns: d.filePatterns, priority: d.priority })),
    out: sel.selectDefinitionsForWorkspace(definitions).map(d => definitions.indexOf(d)),
}));
const languageDefs = [
    ...presets.builtInLanguageServerDefinitions(),
    def({ languageIds: ['plaintext'], extensionLanguageIds: { '.txt': 'plaintext' } }),
    def({ languageIds: ['a', 'b'], extensionLanguageIds: { '': 'noext', '.LOG': 'upper' } }),
    def({ languageIds: [] }),
];
golden.languageId = [];
for (const d of languageDefs) {
    for (const p of [...selectPaths, 'src/App.tsx', 'src\\App.tsx', 'notes.log', 'Makefile', 'x.LOG', 'a/b.PYI', 'k.cuh', 'v.m']) {
        const out = sel.resolveLanguageId(d, p);
        golden.languageId.push({ extensionLanguageIds: d.extensionLanguageIds, languageIds: d.languageIds, path: p, out: out === undefined ? null : out });
    }
}

// Server roots: POSIX only (path.resolve follows the host flavour).
process.chdir('/');
golden.serverRootCwd = process.cwd();
golden.serverRoot = [];
const rootCases = [
    { markers: ['tsconfig.json', 'package.json'], root: '/ws', rel: 'packages/app/src/main.ts', existing: ['/ws/packages/app/tsconfig.json'] },
    { markers: ['tsconfig.json', 'package.json'], root: '/ws', rel: 'packages/app/src/main.ts', existing: ['/ws/packages/app/package.json', '/ws/package.json'] },
    { markers: ['tsconfig.json', 'package.json'], root: '/ws', rel: 'src/main.ts', existing: [] },
    { markers: ['tsconfig.json'], root: '/ws', rel: 'src/main.ts', existing: ['/tsconfig.json'] },
    { markers: ['tsconfig.json'], root: '/ws/', rel: 'main.ts', existing: ['/ws/tsconfig.json'] },
    { markers: ['a'], root: '/ws', rel: '../escape/x.ts', existing: ['/escape/a', '/ws/a'] },
    { markers: ['a'], root: '/ws', rel: 'b/../../ws2/x.ts', existing: ['/ws2/a'] },
    { markers: ['a', '../a'], root: '/ws', rel: 'x/y.ts', existing: ['/a'] },
    { markers: [], root: '/ws', rel: 'x/y.ts', existing: [] },
    { markers: ['m'], root: '/', rel: 'x/y.ts', existing: ['/x/m'] },
    { markers: ['m'], root: '/', rel: 'x/y.ts', existing: ['/m'] },
    { markers: ['m'], root: 'rel/ws', rel: 'x/y.ts', existing: [path.resolve('rel/ws/x/m')] },
    { markers: ['m'], root: '/ws', rel: 'x\\y\\z.ts', existing: ['/ws/x/y/m'] },
    { markers: ['m'], root: '/ws', rel: '/abs/z.ts', existing: ['/ws/abs/m'] },
    { markers: ['m'], root: '/ws', rel: '', existing: ['/ws/m'] },
    { markers: ['m'], root: '/ws', rel: 'x/y.ts', existing: ['/ws/x/m', '/ws/m'] },
    { markers: ['sub/m'], root: '/ws', rel: 'x/y.ts', existing: ['/ws/sub/m'] },
];
for (const c of rootCases) {
    const probes = [];
    const exists = candidate => { probes.push(candidate); return c.existing.includes(candidate); };
    const out = sel.resolveServerRoot({ rootMarkers: c.markers }, c.root, c.rel, exists);
    golden.serverRoot.push({ ...c, probes, out });
}

// -------------------------------------------------------------------- presets
golden.builtIns = JSON.stringify(presets.builtInLanguageServerDefinitions());
golden.toolchainIds = presets.TOOLCHAIN_PRESETS.map(p => p.id);
const configuredSets = [
    [],
    [def({ id: 'typescript', command: 'my-tsserver' })],
    [def({ id: 'custom' })],
    [def({ id: 'custom', builtIn: false }), def({ id: 'rust', args: ['--x'], priority: 3, settings: { b: 1, a: [true, null] } })],
    [{ ...presets.CLANGD_PRESET }],
    [def({ id: 'go', builtIn: false, workspaceSymbols: false, sessionScope: 'editing-session', idleTimeoutMs: 0 }), def({ id: 'zz', initializationOptions: { z: 1, a: { '2': 0, '1': 1, b: 'x' } } })],
    [def({ id: 'python', extensionLanguageIds: { '.py': 'py' }, maxSessions: 9, requestTimeoutMs: 5 })],
    [def({ id: 'dup', command: 'a' }), def({ id: 'dup', priority: 2, extra: 'kept' }), def({ id: 'typescript' }), def({ id: 'typescript', args: ['x'] })],
    [{ command: 'no-id' }, { command: 'also-no-id' }, { id: 1 }, { id: '1' }],
];
golden.merge = configuredSets.map(configured => ({ configured: JSON.stringify(configured), out: JSON.stringify(presets.mergeWithBuiltIns(configured)) }));

// ----------------------------------------------------------------- validation
function valid(overrides = {}) {
    return {
        id: 'test-server', displayName: 'Test Server', languageIds: ['plaintext'], filePatterns: ['**/*.txt'],
        command: 'test-language-server', args: ['--stdio'], rootMarkers: ['test.config'], ...overrides,
    };
}
const omit = (key) => { const v = valid(); delete v[key]; return v; };
const definitionInputs = [
    valid(), 'typescript-language-server --stdio', null, 42, true, [], [valid()],
    valid({ command: '' }), valid({ command: '   ' }), valid({ command: '  /usr/bin/x  ' }), valid({ displayName: '  Pad  ' }),
    ...['tsserver; rm -rf /', 'a && b', 'a | b', 'a > b', 'a < b', '`x`', '$HOME/x', "it's", 'say "x"', 'a\nb', 'a\rb', ' x\n', '\n;\n', 'x\u00a0', '\ufeffx\ufeff', '\u0085x']
        .map(command => valid({ command })),
    valid({ command: '/opt/my tools/test-language-server' }), valid({ command: 'C:\\Program Files\\x.exe' }),
    valid({ args: '--stdio --log' }), valid({ args: ['--stdio', 'a\nb'] }), valid({ args: ['a\rb', 'ok', 3, null] }), valid({ args: [' keep '] }), valid({ args: [] }),
    valid({ languageIds: [] }), valid({ languageIds: [' ts ', ''] }), valid({ languageIds: [1] }), valid({ languageIds: 'ts' }),
    valid({ filePatterns: [] }), valid({ filePatterns: ['  **/*.x  '] }), valid({ filePatterns: [' '] }),
    valid({ rootMarkers: [] }), valid({ rootMarkers: [''] }), valid({ rootMarkers: [' m '] }), valid({ rootMarkers: null }),
    ...['Has Spaces', 'UPPER', '-leading-dash', 'sla/sh', '', 'a', '0', 'a.b_c-d', '.x', 'a\n', 'é', 'a b'].map(id => valid({ id })),
    valid({ id: 5 }), valid({ id: null }), valid({ id: ['a'] }), valid({ id: {} }),
    omit('id'), omit('displayName'), omit('languageIds'), omit('filePatterns'), omit('command'), omit('args'), omit('rootMarkers'),
    {}, { id: 'x' }, { extra: 1 },
    valid({ extensionLanguageIds: { TS: 'typescript', '.TSX': 'typescriptreact' } }),
    valid({ extensionLanguageIds: { b: ' x ', A: 'y', '.a': 'z' } }),
    valid({ extensionLanguageIds: { '2': 'two', '1': 'one', x: 'ex' } }),
    valid({ extensionLanguageIds: { a: '', b: 1, c: ' ' } }), valid({ extensionLanguageIds: [] }), valid({ extensionLanguageIds: null }),
    valid({ extensionLanguageIds: 'x' }), valid({ extensionLanguageIds: {} }), valid({ extensionLanguageIds: { 'ÄÖ': 'u', 'İ': 'dot' } }),
    valid({ initializationOptions: { preferences: { includeCompletionsForModuleExports: true } }, settings: { test: { trace: 'off', levels: [1, 2] } } }),
    valid({ initializationOptions: null, settings: [1, 'a', null, { z: 1, a: 2, '10': 3, '9': 4 }] }), valid({ settings: 'x' }), valid({ settings: 1.5e300 }),
    valid({ settings: { 'a"b': '\u2028\u0000', nested: { deeper: [[], {}] } } }),
    valid({ sessionScope: 'workspace', maxSessions: 2, requestTimeoutMs: 120000, idleTimeoutMs: 0, priority: -5, workspaceSymbols: false, builtIn: true }),
    ...[{ sessionScope: 'global' }, { sessionScope: null }, { sessionScope: 1 }, { maxSessions: 0 }, { maxSessions: 1.5 }, { maxSessions: -1.5 }, { maxSessions: '1' },
        { requestTimeoutMs: 0 }, { requestTimeoutMs: -1 }, { requestTimeoutMs: 1e20 }, { requestTimeoutMs: -1e20 }, { idleTimeoutMs: -1 }, { idleTimeoutMs: -0.5 },
        { idleTimeoutMs: 9007199254740991 }, { idleTimeoutMs: 9007199254740992 }, { priority: -9007199254740992 }, { priority: 2.5 }, { priority: 1e21 },
        { priority: null }, { priority: '1' }, { priority: true }, { workspaceSymbols: 'yes' }, { workspaceSymbols: null }, { builtIn: 1 }, { builtIn: false },
        { maxSessions: 1e300 }, { priority: 0 }].map(o => valid(o)),
    valid({ id: 'Bad', displayName: '', languageIds: [], filePatterns: [''], command: 'a;b', args: ['\n'], rootMarkers: [1], extensionLanguageIds: { x: '' }, priority: 1.5, sessionScope: 'x', maxSessions: 0, requestTimeoutMs: 0, idleTimeoutMs: -1, workspaceSymbols: 1, builtIn: 'x' }),
    { builtIn: true, workspaceSymbols: true, idleTimeoutMs: 1, requestTimeoutMs: 2, maxSessions: 3, sessionScope: 'editing-session', priority: 4, settings: { s: 1 }, initializationOptions: { i: 1 }, extensionLanguageIds: { '.q': 'q' }, rootMarkers: [], args: [], command: 'c', filePatterns: ['p'], languageIds: ['l'], displayName: 'D', id: 'd', unknown: 'dropped' },
];
golden.validate = definitionInputs.map(raw => ({ input: JSON.stringify(raw) ?? null, out: JSON.stringify(schema.validateLanguageServerDefinition(raw)) }));
const listInputs = [
    [valid({ id: 'good' }), valid({ id: 'bad', command: '' })],
    [valid({ id: 'dup', displayName: 'First' }), valid({ id: 'dup', displayName: 'Second' })],
    { id: 'x' }, null, 'x', [], [null, 1, valid({ id: 'ok' }), [], valid({ id: 'ok', command: '' }), valid({ id: 'ok' })],
    [{}, valid({ id: 'Dup' }), valid({ id: 'a', extensionLanguageIds: { X: ' y ' } })],
];
golden.validateList = listInputs.map(raw => ({ input: JSON.stringify(raw), out: JSON.stringify(schema.validateLanguageServerDefinitions(raw)) }));

// --------------------------------------------------------------- search paths
const searchInputs = [
    ['  /opt/tools/bin ', '~/.cargo/bin', '~', '/opt/tools/bin'], ['C:\\tools\\bin', '~\\scoop\\shims', 'C:/x', '\\\\server\\share\\bin', '/unix', '\\root'],
    ['relative/bin', './x', '~x', '~user/bin', ''], ['   ', 'a\0b', '/a\rb', '/a\nb', '/a:b', 'C:\\a;b', 'C:', 'C:rel', 'c:\\', '1:\\x'],
    [1, null, true, {}, []], 'not-a-list', null, {}, [], Array.from({ length: 33 }, (_, i) => `/p${i}`), Array.from({ length: 33 }, () => '/same'),
    ['/' + 'x'.repeat(1023), '/' + 'x'.repeat(1024), '/' + '😀'.repeat(512), '/' + 'é'.repeat(1023), '/' + 'é'.repeat(1024)],
    ['\u00a0/opt\u00a0', '\ufeff~', '\u0085/x'],
];
golden.validateSearchPaths = [];
for (const platform of ['linux', 'darwin', 'win32']) {
    for (const raw of searchInputs) {
        golden.validateSearchPaths.push({ platform, input: JSON.stringify(raw), out: JSON.stringify(sp.validateSearchPaths(raw, { platform })) });
    }
}
const envCases = [
    { paths: undefined, env: { PATH: '/usr/bin' } }, { paths: [], env: { PATH: '/usr/bin' } },
    { paths: ['/opt/bin', '~/.cargo/bin', '~', '~\\x', '~/'], env: { PATH: '/usr/bin', HOME: '/h' } },
    { paths: ['/opt/bin'], env: {} }, { paths: ['/opt/bin'], env: { PATH: '' } },
    { paths: ['C:\\bin', '~\\x', '~/y', '~'], env: { Path: 'C:\\Windows', PATH: 'ignored', path: 'lower' } },
    { paths: ['C:\\bin'], env: { pAtH: 'mixed' } }, { paths: ['C:\\bin'], env: { OTHER: '1' } },
    { paths: ['~/../up', '~/a/./b//c'], env: { PATH: 'p' } },
];
golden.buildEnv = [];
for (const platform of ['linux', 'win32']) {
    for (const homeDir of ['/home/u', 'C:\\Users\\u', '']) {
        for (const c of envCases) {
            const result = sp.buildLanguageServerEnv(c.paths, { platform, env: c.env, homeDir });
            golden.buildEnv.push({ platform, homeDir, paths: c.paths ?? null, envKeys: Object.keys(c.env), env: c.env, out: result === undefined ? null : result });
        }
    }
}
golden.maxSearchPaths = sp.MAX_SEARCH_PATHS;
golden.maxSearchPathLength = sp.MAX_SEARCH_PATH_LENGTH;

// ------------------------------------------------------------------ detection
golden.detectionExcluded = det.DETECTION_EXCLUDED_DIRECTORIES;
golden.detectionMaxDepth = det.DETECTION_MAX_DEPTH;
golden.detectionMaxEntries = det.DETECTION_MAX_ENTRIES;
const markerScenarios = [
    'Cargo.toml', 'package.json', 'tsconfig.json', 'jsconfig.json', 'pyproject.toml', 'requirements.txt', 'setup.py', 'setup.cfg',
    'pyrightconfig.json', 'compile_commands.json', '.clangd', 'compile_flags.txt', 'go.mod', 'go.work', 'Gemfile', 'composer.json',
    'Package.swift', 'build.zig', '.luarc.json', '.luarc.jsonc',
].map(marker => ({ name: `marker ${marker}`, files: [marker] }));
const fileScenarios = [
    'src/main.rs', 'src/app.tsx', 'scripts/tool.py', 'src/main.cpp', 'cmd/main.go', 'src/App.cs', 'src/main/java/App.java', 'app/src/Main.kt',
    'Sources/App.swift', 'lib/app.rb', 'public/index.php', 'scripts/setup.sh', 'config/app.yaml', 'init.lua', 'infra/main.tf', 'src/main.zig',
].map(file => ({ name: `file ${file}`, files: [file] }));
const excludedFiles = [];
for (const excluded of det.DETECTION_EXCLUDED_DIRECTORIES) {
    for (const ext of ['rs', 'py', 'ts', 'cpp']) excludedFiles.push(`${excluded}/vendored.${ext}`);
}
const scenarios = [
    ...markerScenarios, ...fileScenarios,
    { name: 'nested marker only', files: ['crates/inner/Cargo.toml'] },
    { name: 'depth limit', files: ['a/b/c/deep.rs'] },
    { name: 'below depth limit', files: ['a/b/c/d/too-deep.rs'] },
    { name: 'budget', files: [...Array.from({ length: 20 }, (_, i) => `filler-${i}.txt`), 'zz-last.rs'], options: { maxEntries: 5 } },
    { name: 'budget large enough', files: [...Array.from({ length: 20 }, (_, i) => `filler-${i}.txt`), 'zz-last.rs'], options: { maxEntries: 21 } },
    { name: 'budget exhausted by dirs', files: ['d1/x.txt', 'd2/x.txt', 'd3/y.rs'], options: { maxEntries: 4 } },
    { name: 'depth zero', files: ['a/x.rs', 'b.py'], options: { maxDepth: 0 } },
    { name: 'depth one', files: ['a/x.rs', 'a/b/y.go'], options: { maxDepth: 1 } },
    { name: 'mixed', files: ['Cargo.toml', 'package.json', 'pyproject.toml', 'src/main.cpp'] },
    { name: 'marker plus extension', files: ['Cargo.toml', 'tools/generate.py'] },
    { name: 'empty', files: [] },
    { name: 'excluded only', files: excludedFiles },
    { name: 'missing root', files: [], root: 'missing' },
    { name: 'root is a file', files: ['f'], root: 'f' },
    { name: 'marker directory counts', dirs: ['Cargo.toml'], files: [] },
    { name: 'excluded name is a file', files: ['target', 'node_modules.rs'] },
    { name: 'custom definitions', files: ['x.foo', 'sub/y.bar', 'marker.m'], options: { definitions: [
        def({ id: 'foo', filePatterns: ['**/*.foo'] }), def({ id: 'bar', filePatterns: ['sub/*.bar'], rootMarkers: [] }),
        def({ id: 'none', filePatterns: [] }), def({ id: 'mk', filePatterns: [], rootMarkers: ['marker.m'] }),
        def({ id: 'up', filePatterns: [], rootMarkers: ['../outside'] }), def({ id: 'foo2', filePatterns: ['*.foo'] }),
    ] } },
    { name: 'custom definitions none', files: ['x.txt'], options: { definitions: [] } },
    { name: 'shallow first', files: ['a/b/c/x.rs', 'y.rs'], options: { maxEntries: 3 } },
];
golden.detection = [];
for (const scenario of scenarios) {
    const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'coc-lsp-detect-golden-')));
    fs.mkdirSync(path.join(root, 'ws'));
    if (scenario.options?.definitions?.some(d => d.id === 'up')) fs.writeFileSync(path.join(root, 'outside'), '');
    const ws = path.join(root, 'ws');
    for (const dir of scenario.dirs ?? []) fs.mkdirSync(path.join(ws, dir), { recursive: true });
    for (const file of scenario.files) {
        fs.mkdirSync(path.dirname(path.join(ws, file)), { recursive: true });
        fs.writeFileSync(path.join(ws, file), '');
    }
    const target = scenario.root ? path.join(ws, scenario.root) : ws;
    const out = det.detectWorkspaceLanguages(target, scenario.options ?? {});
    fs.rmSync(root, { recursive: true, force: true });
    golden.detection.push({ ...scenario, options: scenario.options ? JSON.parse(JSON.stringify(scenario.options)) : undefined, out });
}

fs.writeFileSync(out, `${JSON.stringify(golden, null, 1)}\n`);
console.log(`wrote ${out}`);

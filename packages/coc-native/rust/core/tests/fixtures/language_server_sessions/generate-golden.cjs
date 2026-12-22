// Generates golden.json (with scenarios.cjs) from the TypeScript this module replaced:
// packages/coc/src/server/language-servers/{session,manager,client-requests,
// prime-document,file-identity,config-ops}.ts before the Rust port. Compile
// them (and what they import) to CommonJS:
//   tsc --outDir <dist> --module commonjs --target es2022 --esModuleInterop \
//       --skipLibCheck --rootDir src/server <the files above>
//   NODE_PATH=node_modules node generate-golden.cjs golden.json <dist>
// (<dist>/language-servers/*.js), with coc-native built from the same commit.
//
// Sections:
// - configuration, registrations, capabilities: the client-request answers.
// - failures, exits, progress: the session lifecycle's decisions, recorded by
//   calling the old session's methods on a session that never spawned.
// - sessions: whole sessions over a scripted fake connection; every state the
//   session emitted and every notification it sent.
// - manager: acquire/release/eviction/config-change scenarios over fake
//   sessions; handles, closed events and listed states.
// - keys, labels: the manager's session keys and project-root labels, for
//   POSIX and Windows paths.
// - prime, identity: document priming and file identity over temp trees, and
//   identity over a fake filesystem (POSIX and Windows flavours).
// - installable: which effective definitions keep CoC's one-click install.
//
// tests/language_server_sessions.rs replays the decision sections through the
// Rust core; test/language-server-sessions-boundary.test.ts replays them
// through the TS wrapper; packages/coc/test/server/language-servers/
// sessions-golden.test.ts replays `sessions` and `manager` through the ported
// session and manager.
const fs = require('fs');
const os = require('os');
const path = require('path');
const Module = require('module');

const out = path.resolve(process.argv[2]);
const D = path.resolve(process.argv[3]);
const native = require('@plusplusoneplusplus/coc-native');

// ----------------------------------------------------------------- loading

let connectionFactory;
let fsOverride;
let pathOverride;
const realLoad = Module._load;
Module._load = function load(request, parent, isMain) {
    if (request === '@plusplusoneplusplus/coc-native') {
        return {
            ...native,
            LanguageServerConnection: function FakeConnectionProxy(options) {
                return connectionFactory(options);
            },
        };
    }
    if (request === 'fs' && fsOverride) return fsOverride;
    if (request === 'path' && pathOverride) return pathOverride;
    return realLoad.call(this, request, parent, isMain);
};
function fresh(file) {
    const resolved = require.resolve(path.join(D, 'language-servers', file));
    delete require.cache[resolved];
    return require(resolved);
}
const { LanguageServerSession } = fresh('session.js');
const clientRequests = fresh('client-requests.js');
const { LanguageServerManager } = fresh('manager.js');
// The instance manager.js loaded, so its config-change events reach the manager.
const repository = require(path.join(D, 'language-servers', 'repository.js'));
const { resolvePrimeDocument } = fresh('prime-document.js');
const managerSource = fs.readFileSync(path.join(D, 'language-servers', 'manager.js'), 'utf8');

const golden = {};

// ------------------------------------------------------- client requests

const settingsCases = [
    undefined,
    null,
    { typescript: { inlayHints: { enabled: true, mode: 'all' }, format: { semicolons: 'insert' } }, z: 1, a: [1, 2] },
    [1, 2, 3],
    'text',
    7,
    { a: { b: null }, 'a.b': 3, constructor: 9, nested: { toString: 'own' } },
    { __proto__: null, x: 1 },
];
const sections = [
    undefined, null, '', 'typescript', 'typescript.inlayHints', 'typescript.inlayHints.enabled', 'typescript.missing',
    'a', 'a.b', 'a.b.c', 'a.b', 'z', 'z.y', 'nested.toString', 'toString', 'constructor', 'hasOwnProperty.x',
    '__proto__', '__proto__.x', 'x', 7, true, { section: 'a' }, 'typescript..format', '.', 'a.0',
];
const asJson = (value) => JSON.stringify([value]);
golden.configuration = [];
for (const settingsValue of settingsCases) {
    const settings = settingsValue === undefined ? undefined : JSON.parse(JSON.stringify(settingsValue));
    for (const section of sections) {
        golden.configuration.push({
            settings: settings === undefined ? null : JSON.stringify(settings),
            section: section === undefined ? null : JSON.stringify(section),
            result: asJson(clientRequests.resolveConfigurationSection(settings, section)),
        });
    }
    const handlers = new clientRequests.LanguageServerClientRequests({ settings, workspaceFolders: () => [] }).handlers();
    for (const params of [
        undefined, null, 5, {}, { items: 'x' }, { items: [] },
        { items: [{ section: 'typescript' }, {}, null, { section: 'a.b' }, 4, { section: '' }, { section: 3 }] },
    ]) {
        golden.configuration.push({
            settings: settings === undefined ? null : JSON.stringify(settings),
            params: params === undefined ? null : JSON.stringify(params),
            result: JSON.stringify(handlers.get('workspace/configuration')(params)),
        });
    }
}

const registrationSequences = [
    [
        ['register', { registrations: [{ id: '1', method: 'workspace/didChangeWatchedFiles', registerOptions: { watchers: [{ globPattern: '**/*', kind: 7 }] } }] }],
        ['register', { registrations: [{ id: '2', method: 'textDocument/semanticTokens' }, { id: 3, method: 'bad' }, null, { id: '4' }] }],
        ['register', { registrations: [{ id: '1', method: 'replaced', registerOptions: { z: 1, a: 2 } }] }],
        ['unregister', { unregisterations: [{ id: '2' }, { id: 'missing' }] }],
        ['unregister', { unregistrations: [{ id: '1' }] }],
        ['unregister', { unregisterations: [{ id: '4' }] }],
        ['register', { registrations: [] }],
        ['register', null],
        ['register', { registrations: 'x' }],
        ['reset'],
    ],
    [
        ['unregister', { unregisterations: 'x', unregistrations: [{ id: 'a' }] }],
        ['register', { registrations: [{ id: 'a', method: 'm', extra: true }, { id: 'b', method: 'n', registerOptions: null }] }],
        ['unregister', { unregisterations: 'x', unregistrations: [{ id: 'a' }] }],
        ['unregister', { unregisterations: [{ id: 5 }, null, { id: 'b' }] }],
        ['reset'],
        ['register', 7],
    ],
];
golden.registrations = registrationSequences.map((steps) => {
    let changes = 0;
    let last;
    const requests = new clientRequests.LanguageServerClientRequests({
        workspaceFolders: () => [],
        onRegistrationsChanged: (registrations) => { changes++; last = registrations; },
    });
    const handlers = requests.handlers();
    return steps.map(([op, params]) => {
        const before = changes;
        if (op === 'reset') requests.reset();
        else handlers.get(op === 'register' ? 'client/registerCapability' : 'client/unregisterCapability')(params);
        return {
            op,
            params: params === undefined ? null : JSON.stringify(params),
            changed: changes !== before,
            emitted: changes !== before ? JSON.stringify(last) : null,
            registrations: JSON.stringify(requests.getRegistrations()),
            has: ['workspace/didChangeWatchedFiles', 'textDocument/semanticTokens', 'replaced', 'm', 'n'].filter((m) => requests.hasRegistration(m)),
        };
    });
});
golden.capabilities = JSON.stringify(clientRequests.DEFAULT_CLIENT_CAPABILITIES);

// --------------------------------------------------- session decisions

const { ROOT, stateJson } = require('./scenarios.cjs');
function bareSession(overrides = {}) {
    const states = [];
    const session = new LanguageServerSession({
        definition: { id: 'demo', displayName: 'Demo', command: overrides.command ?? '/opt/tools/bin/demo-ls', args: [], languageIds: ['plaintext'], filePatterns: ['**/*.txt'] },
        rootPath: ROOT,
        commandLabel: overrides.commandLabel,
        unavailableDetail: overrides.unavailableDetail,
        recoveryCommand: overrides.recoveryCommand,
        runtimeLabel: overrides.runtimeLabel,
        maxRestarts: overrides.maxRestarts,
        restartBackoffMs: overrides.restartBackoffMs,
        onStateChange: (state) => states.push(state),
    });
    session.lastProcess = { stderrTail: () => overrides.stderr ?? '' };
    return { session, states };
}

const failureMessages = [
    'spawn /opt/tools/bin/demo-ls ENOENT',
    `cannot open ${ROOT}/src/index.txt: denied`,
    'HOME=/home/someone TOKEN=abc123 failed',
    'C:\\Users\\someone\\demo.exe failed; D:/x/y.z (c:\\a\\b) ok',
    'plain words, nothing secret.',
    '',
];
const stderrs = ['', 'line one\nline two\nline three\nline four /var/log/demo.log\n', '  \n', 'error: toolchain \'stable\' is not installed', 'PATH=/usr/bin:/bin\n'];
golden.failures = [];
for (const code of ['ENOENT', 'EACCES', undefined]) {
    for (const message of failureMessages.slice(0, 4)) {
        for (const extra of [
            {},
            { commandLabel: 'demo-ls', unavailableDetail: 'Install demo with `demo install`', recoveryCommand: 'demo install' },
            { unavailableDetail: '' },
            { command: 'demo-ls', stderr: stderrs[1] },
        ]) {
            const { session, states } = bareSession(extra);
            session.lastProcess = undefined;
            const error = Object.assign(new Error(message), code ? { code } : {});
            session.failUnavailable(error);
            golden.failures.push({ kind: 'spawn', code: code ?? null, message, options: extra, state: stateJson(states.at(-1)) });
        }
    }
}
for (const prefix of ['Language server initialization failed', 'Language server crashed (exit code 1); restart failed']) {
    for (const message of failureMessages) {
        for (const stderr of stderrs) {
            const { session } = bareSession({ stderr });
            golden.failures.push({ kind: 'describe', prefix, message, stderr, detail: session.describeFailure(prefix, message ? new Error(message) : undefined) });
        }
    }
}

// Exits: handleProcessExit with the restart budget and references in play.
golden.exits = [];
for (const references of [0, 1]) {
    for (const reachedReady of [false, true]) {
        for (const restarts of [0, 1, 2, 3]) {
            for (const options of [{}, { maxRestarts: 0 }, { maxRestarts: 5, restartBackoffMs: 250 }, { stderr: stderrs[1] }]) {
                for (const how of ['exit code 1', 'signal SIGTERM']) {
                    const { session, states } = bareSession(options);
                    const child = {};
                    session.child = child;
                    session.references = references;
                    session.reachedReady = reachedReady;
                    session.restarts = restarts;
                    let delay = null;
                    const realSetTimeout = global.setTimeout;
                    global.setTimeout = (fn, ms) => { delay = ms; return { unref() {} }; };
                    try {
                        session.handleProcessExit(child, how);
                    } finally {
                        global.setTimeout = realSetTimeout;
                    }
                    golden.exits.push({
                        references, reachedReady, restarts, options, how,
                        delay,
                        restartsAfter: session.restarts,
                        lastCrashDetail: session.lastCrashDetail,
                        state: stateJson(states.at(-1)),
                    });
                }
            }
        }
    }
}

// Progress: begin/end bookkeeping, indexing transitions, request suspension.
golden.progress = [];
const progressScripts = [
    [{ token: 'a', value: { kind: 'begin' } }, { token: 'a', value: { kind: 'report' } }, { token: 'a', value: { kind: 'end' } }],
    [{ token: 1, value: { kind: 'begin' } }, { token: '1', value: { kind: 'begin' } }, { token: 1, value: { kind: 'end' } }, { token: '1', value: { kind: 'end' } }],
    [null, 5, { token: true, value: { kind: 'begin' } }, { token: 'x' }, { token: 'x', value: null }, { token: 'x', value: { kind: 'end' } }, { token: 'x', value: {} }],
    [{ token: 'a', value: { kind: 'begin' } }, { token: 'a', value: { kind: 'begin' } }, { token: 'b', value: { kind: 'begin' } }, { token: 'a', value: { kind: 'end' } }, { token: 'b', value: { kind: 'end' } }, { token: 'b', value: { kind: 'end' } }],
    [{ token: 1.5, value: { kind: 'begin' } }, { token: 1.5, value: { kind: 'end' } }],
];
for (const status of ['ready', 'starting', 'indexing']) {
    for (const live of [true, false]) {
        for (const current of [true, false]) {
            for (const script of progressScripts) {
                const { session, states } = bareSession();
                session.state.status = status;
                const suspends = [];
                const connection = { setRequestTimeoutsSuspended: (value) => suspends.push(value) };
                session.connection = live ? (current ? connection : {}) : undefined;
                const steps = script.map((params) => {
                    const before = states.length;
                    const suspendBefore = suspends.length;
                    session.handleProgress(connection, params);
                    return {
                        params: JSON.stringify(params),
                        suspend: suspends.length > suspendBefore ? suspends.at(-1) : null,
                        status: states.length > before ? states.at(-1).status : null,
                    };
                });
                golden.progress.push({ status, live, current: live && current, steps });
            }
        }
    }
}

// ---------------------------------------------- whole sessions, scripted

const scenarios = require('./scenarios.cjs');

// ------------------------------------------------------------ manager

function extractFunction(name) {
    const start = managerSource.indexOf(`function ${name}(`);
    let depth = 0;
    let i = managerSource.indexOf('{', start);
    for (; i < managerSource.length; i++) {
        if (managerSource[i] === '{') depth++;
        else if (managerSource[i] === '}' && --depth === 0) break;
    }
    return managerSource.slice(start, i + 1);
}
const helpers = (pathApi) => new Function('path', 'coc_native_1', `${extractFunction('relativeRootLabel')}\n${extractFunction('sessionKey')}\n${extractFunction('normalizeDocumentPath')}\nreturn { relativeRootLabel, sessionKey, normalizeDocumentPath };`)(pathApi, native);
golden.labels = [];
for (const [flavour, pathApi, cases] of [
    ['posix', path.posix, [['/w', '/w'], ['/w', '/w/a/b'], ['/w/', '/w/a'], ['/w', '/other/x'], ['/w', '/'], ['/w/a', '/w'], ['/w', '/w/..'], ['/w', '/w/a/../b'], ['/w', '/wx/y']]],
    ['win32', path.win32, [['C:\\w', 'C:\\w'], ['C:\\w', 'C:\\w\\a\\b'], ['C:\\w', 'c:\\W\\a'], ['C:\\w', 'D:\\w\\a'], ['C:\\w', 'C:\\other'], ['\\\\srv\\share\\w', '\\\\srv\\share\\w\\a'], ['C:\\w\\a', 'C:\\w'], ['C:/w', 'C:/w/a/b']]],
]) {
    const fns = helpers(pathApi);
    for (const [workspaceRoot, rootPath] of cases) {
        golden.labels.push({ flavour, workspaceRoot, rootPath, label: fns.relativeRootLabel(workspaceRoot, rootPath) });
    }
    for (const relative of ['a/b.txt', './a/b.txt', 'a//b.txt', 'a/./b.txt', 'a/../b.txt', 'a\\b.txt', '/a/b.txt', '', 'a/b/', '..', 'a/../../b']) {
        golden.labels.push({ flavour, relative, documentKey: fns.normalizeDocumentPath(relative) });
    }
}
const keyFns = helpers(path);
golden.keys = [
    ['ws', 'edit', 'demo', '/w/a'], ['ws', undefined, 'demo', '/w'], ['w|s', 'e d', 'dé/mo', 'C:\\w\\a b'], ['', '', '', ''], ['a%b', "(x)!*'~", '_-.', '?#&='],
].map(([workspaceId, editingSessionId, definitionId, rootPath]) => ({
    workspaceId, editingSessionId: editingSessionId ?? null, definitionId, rootPath,
    key: keyFns.sessionKey(workspaceId, editingSessionId, definitionId, rootPath),
}));

// ------------------------------------------------------ prime documents

const primeTrees = [
    { name: 'shallow wins', files: { 'z.txt': 'z', 'b/a.txt': 'deep', 'a.md': 'md' } },
    { name: 'name order is code-unit order', files: { 'b.txt': 'b', 'B.txt': 'B2', 'a b.txt': 'space' }, caseSensitiveOnly: true },
    { name: 'excluded folders', files: { 'node_modules/a.txt': 'x', '.git/a.txt': 'y', 'src/real.txt': 'real' } },
    { name: 'too large', files: { 'a.txt': 'x'.repeat(40), 'b.txt': 'ok' }, limits: { maxBytes: 10 } },
    { name: 'depth', files: { 'a/b/c/d.txt': 'deep' }, limits: { maxDepth: 2 } },
    { name: 'depth reached', files: { 'a/b/c/d.txt': 'deep' }, limits: { maxDepth: 3 } },
    { name: 'budget', files: { 'a/1.md': '', 'a/2.md': '', 'b.txt': 'b' }, limits: { maxEntries: 2 } },
    { name: 'budget exact', files: { 'b.txt': 'b' }, limits: { maxEntries: 1 } },
    { name: 'nothing', files: { 'a.md': 'x' } },
    { name: 'utf8 and extension language', files: { 'x.mdx': 'h\u00e9llo \u{1F600}', 'x.TXT': 'upper' }, definition: { filePatterns: ['**/*.mdx', '**/*.TXT'], languageIds: ['plaintext'], extensionLanguageIds: { '.mdx': 'mdx', '.txt': 'text' } } },
    { name: 'escaping', files: { 'dir with space/f#1%.txt': 'hash' } },
    { name: 'invalid utf8', files: { 'a.txt': Buffer.from([0x61, 0xff, 0x62, 0xe2, 0x82]) } },
];
function primeScenario(tree) {
    const root = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), 'lspsess-prime-')));
    const project = path.join(root, 'project');
    fs.mkdirSync(project);
    for (const [relative, content] of Object.entries(tree.files)) {
        const target = path.join(project, ...relative.split('/'));
        fs.mkdirSync(path.dirname(target), { recursive: true });
        fs.writeFileSync(target, content);
    }
    const definition = { id: 'demo', displayName: 'Demo', command: 'x', args: [], languageIds: ['plaintext'], filePatterns: ['**/*.txt'], ...(tree.definition ?? {}) };
    const document = resolvePrimeDocument(definition, project, tree.limits);
    const base = require('url').pathToFileURL(project).href;
    fs.rmSync(root, { recursive: true, force: true });
    return {
        name: tree.name,
        files: Object.fromEntries(Object.entries(tree.files).map(([k, v]) => [k, Buffer.isBuffer(v) ? { bytes: [...v] } : v])),
        caseSensitiveOnly: tree.caseSensitiveOnly ?? false,
        definition,
        limits: tree.limits ?? {},
        document: document ? { relativeUri: document.uri.slice(base.length), languageId: document.languageId, text: document.text } : null,
    };
}

// ------------------------------------------------------ file identity

function identityOnDisk() {
    const results = [];
    const root = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), 'lspsess-identity-')));
    const workspace = path.join(root, 'workspace');
    fs.mkdirSync(path.join(workspace, 'folder', 'deep'), { recursive: true });
    fs.writeFileSync(path.join(workspace, 'Mixed #%.ts'), 'one');
    fs.writeFileSync(path.join(workspace, 'folder', 'deep', 'file.txt'), 'x');
    fs.writeFileSync(path.join(root, 'outside.txt'), 'x');
    const { resolveFileIdentity } = fresh('file-identity.js');
    for (const relative of ['Mixed #%.ts', 'folder/deep/file.txt', 'folder\\deep\\file.txt', './folder/deep/file.txt', 'folder//deep/file.txt', 'folder', 'missing', 'folder/missing.txt', '../outside.txt', 'sub/../../secret', '/secret', '\\secret', 'C:\\secret', 'c:x', '\\\\server\\share\\secret', 'a/../b', '', 'a/./b', 'a\0b', 'folder/deep/file.txt/']) {
        let result;
        try {
            result = { ok: resolveFileIdentity(workspace, relative) };
        } catch (error) {
            result = { error: classify(error.message) };
        }
        results.push({ relative, ...result });
    }
    fs.rmSync(root, { recursive: true, force: true });
    return results;
}
// Messages of our own are exact; the filesystem's own errors (ENOENT and so
// on) are recorded as `fs`, since their wording belongs to the platform.
function classify(message) {
    return /^(Invalid workspace file path\.|File identity is ambiguous\. Retry opening the file\.|File identity escapes the workspace\.|File identity requires a regular file\.)$/.test(message) ? message : 'fs';
}

const fakeFsScenarios = [
    { name: 'exact spelling', flavour: 'posix', root: '/repo', dirs: { '/repo': ['Name.ts'] }, ids: { '/repo/Name.ts': [1, 1] }, files: ['/repo/Name.ts'], queries: ['Name.ts', 'name.ts'] },
    { name: 'case-insensitive alias', flavour: 'posix', root: '/repo', dirs: { '/repo': ['Name.ts'] }, ids: { '/repo/Name.ts': [1, 1], '/repo/name.ts': [1, 1], '/repo/NAME.TS': [1, 1] }, files: ['/repo/Name.ts', '/repo/name.ts'], queries: ['Name.ts', 'name.ts', 'NAME.TS', 'nAme.ts'] },
    { name: 'case-sensitive pair', flavour: 'posix', root: '/repo', dirs: { '/repo': ['Name.ts', 'name.ts'] }, ids: { '/repo/Name.ts': [1, 1], '/repo/name.ts': [1, 2] }, files: ['/repo/Name.ts', '/repo/name.ts'], queries: ['Name.ts', 'name.ts', 'NAME.ts'] },
    { name: 'ambiguous twins', flavour: 'posix', root: '/repo', dirs: { '/repo': ['A.ts', 'a.ts'] }, ids: { '/repo/A.ts': [1, 5], '/repo/a.ts': [1, 5], '/repo/A.TS': [1, 5] }, files: ['/repo/A.TS'], queries: ['A.TS'] },
    { name: 'zero inode', flavour: 'posix', root: '/repo', dirs: { '/repo': ['Name.ts'] }, ids: { '/repo/Name.ts': [1, 0], '/repo/name.ts': [1, 0] }, files: ['/repo/Name.ts', '/repo/name.ts'], queries: ['name.ts'] },
    { name: 'other device', flavour: 'posix', root: '/repo', dirs: { '/repo': ['Name.ts'] }, ids: { '/repo/Name.ts': [1, 4], '/repo/name.ts': [2, 4] }, files: ['/repo/name.ts'], queries: ['name.ts'] },
    { name: 'trailing dots and spaces', flavour: 'win32', root: 'C:\\Repo', dirs: { 'C:\\Repo': ['Name.ts'] }, ids: { 'C:\\Repo\\Name.ts': [3, 1], 'C:\\Repo\\name.ts. .': [3, 1], 'C:\\Repo\\NAME.TS': [3, 1] }, files: ['C:\\Repo\\Name.ts'], queries: ['name.ts. .', 'NAME.TS', 'Name.ts'] },
    { name: 'unicode fold', flavour: 'posix', root: '/r', dirs: { '/r': ['Stra\u00dfe.txt', 'e\u0301.txt'] }, ids: { '/r/Stra\u00dfe.txt': [1, 1], '/r/STRASSE.txt': [1, 1], '/r/strasse.txt': [1, 1], '/r/e\u0301.txt': [1, 2], '/r/\u00e9.txt': [1, 2], '/r/\u00c9.TXT': [1, 2] }, files: ['/r/Stra\u00dfe.txt', '/r/e\u0301.txt'], queries: ['STRASSE.txt', 'strasse.txt', '\u00e9.txt', '\u00c9.TXT'] },
    { name: 'nested with realpath escape', flavour: 'posix', root: '/repo/', dirs: { '/repo': ['src', 'link'], '/repo/src': ['a.ts'], '/repo/link': ['b.ts'] }, ids: { '/repo/src': [1, 10], '/repo/src/a.ts': [1, 11], '/repo/link': [1, 12], '/repo/link/b.ts': [1, 13] }, real: { '/repo/link': '/elsewhere', '/repo/link/b.ts': '/elsewhere/b.ts' }, files: ['/repo/src/a.ts', '/elsewhere/b.ts'], queries: ['src/a.ts', 'link/b.ts', 'src', 'src/a.ts/x'] },
    { name: 'sibling prefix', flavour: 'posix', root: '/repo', dirs: { '/repo': ['x'] }, ids: { '/repo/x': [1, 1] }, real: { '/repo/x': '/repo-other/x' }, files: ['/repo-other/x'], queries: ['x'] },
    { name: 'windows drive', flavour: 'win32', root: 'C:\\Owner\\Repo', dirs: { 'C:\\Owner\\Repo': ['Mixed #%.ts', 'Sub'], 'C:\\Owner\\Repo\\Sub': ['F.ts'] }, ids: { 'C:\\Owner\\Repo\\Mixed #%.ts': [1, 1], 'C:\\Owner\\Repo\\mixed #%.ts': [1, 1], 'C:\\Owner\\Repo\\sub': [1, 2], 'C:\\Owner\\Repo\\Sub': [1, 2], 'C:\\Owner\\Repo\\Sub\\f.ts': [1, 3], 'C:\\Owner\\Repo\\Sub\\F.ts': [1, 3] }, real: { 'C:\\Owner\\Repo\\sub': 'C:\\Owner\\Repo\\Sub', 'C:\\Owner\\Repo\\Sub\\f.ts': 'C:\\Owner\\Repo\\Sub\\F.ts' }, files: ['C:\\Owner\\Repo\\Mixed #%.ts', 'C:\\Owner\\Repo\\Sub\\F.ts'], queries: ['mixed #%.ts', 'sub/f.ts', 'Sub\\F.ts', '..\\outside', 'D:\\x'] },
    { name: 'windows unc', flavour: 'win32', root: '\\\\server\\share\\Repo', dirs: { '\\\\server\\share\\Repo': ['Mixed #%.ts'] }, ids: { '\\\\server\\share\\Repo\\Mixed #%.ts': [1, 1], '\\\\server\\share\\Repo\\mixed #%.ts': [1, 1] }, files: ['\\\\server\\share\\Repo\\Mixed #%.ts'], queries: ['mixed #%.ts', 'Mixed #%.ts'] },
    { name: 'readdir fails', flavour: 'posix', root: '/repo', dirs: {}, ids: { '/repo/a': [1, 1] }, files: ['/repo/a'], queries: ['a'] },
    { name: 'candidate lstat fails', flavour: 'posix', root: '/repo', dirs: { '/repo': ['A', 'Gone'] }, ids: { '/repo/a': [1, 1], '/repo/A': [1, 1] }, files: ['/repo/A'], queries: ['a', 'gone'] },
];
function identityFake(scenario) {
    const api = scenario.flavour === 'win32' ? path.win32 : path.posix;
    const real = scenario.real ?? {};
    const realpath = (value) => {
        const resolved = api.resolve(value);
        if (real[resolved]) return real[resolved];
        // A parent's real path carries into its children.
        for (const [from, to] of Object.entries(real)) {
            if (resolved.startsWith(from + api.sep)) return to + resolved.slice(from.length);
        }
        return resolved;
    };
    const enoent = (call, p) => Object.assign(new Error(`ENOENT: no such file or directory, ${call} '${p}'`), { code: 'ENOENT' });
    fsOverride = {
        realpathSync: Object.assign((value) => realpath(value), { native: (value) => realpath(value) }),
        readdirSync: (value) => {
            const entries = scenario.dirs[api.resolve(value)];
            if (!entries) throw enoent('scandir', value);
            return [...entries];
        },
        lstatSync: (value) => {
            const id = scenario.ids[value];
            if (!id) throw enoent('lstat', value);
            return { dev: BigInt(id[0]), ino: BigInt(id[1]) };
        },
        statSync: (value) => {
            const target = realpath(value);
            if (scenario.files.includes(target)) return { isFile: () => true };
            if (scenario.dirs[target]) return { isFile: () => false };
            throw enoent('stat', value);
        },
    };
    pathOverride = api;
    try {
        const { resolveFileIdentity } = fresh('file-identity.js');
        return scenario.queries.map((relative) => {
            try {
                return { relative, ok: resolveFileIdentity(scenario.root, relative) };
            } catch (error) {
                return { relative, error: classify(error.message) };
            }
        });
    } finally {
        fsOverride = undefined;
        pathOverride = undefined;
    }
}

// ------------------------------------------------------- installable

function installableCases() {
    const presets = native.builtInLanguageServerDefinitions();
    const ids = native.installableDefinitionIds ? native.installableDefinitionIds() : [];
    const allIds = [...new Set([...ids, ...presets.map((p) => p.id), 'custom', 'missing'])];
    const cases = [
        [],
        native.mergeWithBuiltIns([]),
        native.mergeWithBuiltIns([{ ...presets.find((p) => p.id === 'gopls') ?? presets[0], command: 'my-gopls' }]),
        [{ id: 'custom', displayName: 'C', command: 'c', args: [], languageIds: ['c'], filePatterns: ['*.c'] }],
        presets.slice(0, 3),
    ];
    return cases.map((effective) => {
        const presetCommands = new Map(presets.map((preset) => [preset.id, preset.command]));
        return {
            ids: allIds,
            effective: effective.map(({ id, command }) => ({ id, command })),
            installable: allIds.filter((id) => effective.some((definition) => definition.id === id && definition.command === presetCommands.get(id))),
        };
    });
}

(async () => {
    golden.sessions = [];
    const sessionDeps = {
        LanguageServerSession,
        RequestError: native.LanguageServerRequestError,
        setConnectionFactory: (factory) => { connectionFactory = factory; },
    };
    for (const scenario of scenarios.sessionScenarios) golden.sessions.push(await scenarios.runSessionScenario(scenario, sessionDeps));
    golden.manager = [];
    const managerDeps = { LanguageServerManager, writeLanguageServerConfig: repository.writeLanguageServerConfig };
    for (const scenario of scenarios.managerScenarios) golden.manager.push(await scenarios.runManagerScenario(scenario, managerDeps));
    golden.prime = primeTrees.map(primeScenario);
    golden.identity = { disk: identityOnDisk(), fake: fakeFsScenarios.map((scenario) => ({ ...scenario, results: identityFake(scenario) })) };
    golden.installable = installableCases();
    fs.writeFileSync(out, `${JSON.stringify(golden, null, 1)}\n`);
    console.log(`wrote ${out}`);
})().catch((error) => {
    console.error(error);
    process.exit(1);
});

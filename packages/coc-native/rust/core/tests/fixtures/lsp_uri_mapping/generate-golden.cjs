// Generates golden.json from the TypeScript URI mapping this module replaced
// (packages/coc/src/server/language-servers/uri-mapping.ts before the Rust
// port). Compile it to CommonJS and run:
//   tsc --outDir <dist> --module commonjs --target es2022 --esModuleInterop \
//       --skipLibCheck uri-mapping.ts
//   NODE_PATH=packages/coc/node_modules:node_modules node generate-golden.cjs golden.json <dist>
// Every case runs twice: once with Node's POSIX `path`/`url`, once with
// `path.win32` and `url`'s `{ windows: true }` variants, which is what the
// module saw on Windows. tests/lsp_uri_mapping.rs replays both flavours
// against the Rust core; packages/coc-native/test/
// lsp-uri-mapping-boundary.test.ts replays this host's flavour through the
// TS wrapper.
const fs = require('fs');
const path = require('path');
const Module = require('module');
const url = require('url');

const out = path.resolve(process.argv[2]);
const D = path.resolve(process.argv[3]);

function load(win32) {
    const file = require.resolve(`${D}/uri-mapping.js`);
    delete require.cache[file];
    const original = Module._load;
    Module._load = function (request, parent, isMain) {
        if (win32 && request === 'path') return path.win32;
        if (win32 && request === 'url') {
            return {
                pathToFileURL: (p) => url.pathToFileURL(p, { windows: true }),
                fileURLToPath: (u) => url.fileURLToPath(u, { windows: true }),
            };
        }
        return original.apply(this, arguments);
    };
    try {
        return require(file);
    } finally {
        Module._load = original;
    }
}

const workspaceIds = ['ws1', 'my ws', 'a/b', 'ü😀', '%41', '', 'x?y#z'];
const relatives = [
    'src/main.ts', 'a b/c d.ts', 'src\\win\\path.ts', './x/../y.ts', '../escape.ts', 'a/../../b', '', '.', '/abs.ts',
    'C:\\abs.ts', 'c:/abs.ts', 'ü/😀.rs', '100%/#hash?.ts', 'a//b///c', 'trailing/', 'semi;colon,comma.ts',
    "quote'\"`<>{}|^.ts", 'tab\tnew\nline.ts', '%2F.ts', '..foo/bar', 'a/..', 'C:rel.ts', '\\\\server\\share\\x',
];
const posixRoots = ['/ws', '/ws/', '/home/u/my repo', '/ws/sub/..', '/', '/ws#1/a?b', '/tmp/ü'];
const winRoots = ['C:\\ws', 'c:\\Ws\\', 'C:/ws', '\\\\server\\share\\ws', 'D:\\', 'C:\\my repo\\ü'];
const fileUris = [
    'file:///ws/src/a.ts', 'file:///ws', 'file:///ws/', 'file:///ws/a%20b/c.ts', 'file:///ws/%C3%BC.ts',
    'file:///ws/a%2Fb.ts', 'file:///ws/a%5Cb.ts', 'file:///ws/a%zz.ts', 'file:///ws/a%E0%A4%A.ts',
    'file://localhost/ws/x.ts', 'file://server/share/ws/x.ts', 'file:///other/x.ts', 'file:///ws/../ws/x.ts',
    'file:///ws/./x.ts', 'file:///ws/x.ts?query#frag', 'file:/ws/x.ts', 'file:ws/x.ts', 'file:///WS/x.ts',
    'file:///c:/ws/x.ts', 'file:///C:/ws/x.ts', 'file:///C%3A/ws/x.ts', 'file:///c%3a/Ws/sub/x.ts',
    'file:///C:/my%20repo/%C3%BC/x.ts', 'file:///D:/x.ts', 'file://server/share/ws/a.ts', 'file://SERVER/share/ws/a.ts',
    'file:///C:/WS/X.TS', 'file:///C|/ws/x.ts', 'file:\\\\\\ws\\x.ts', 'file:///ws/a b.ts', 'file:///ws/\u00e9.ts',
    'file:///home/u/my%20repo/x.rs', 'file:///home/u/my repo/x.rs', 'file:///ws%231/a%3Fb/x.ts', 'file:///tmp/%C3%BC/x',
    'file:///', 'file://', 'FILE:///ws/a.ts', 'file:///ws/a\tb.ts', 'file:///ws/%2e%2e/x.ts', 'file:///ws/%2E/x.ts',
    'untitled:Untitled-1', 'https://example.com/x.ts', 'coc-file://ws1/src/a.ts', '', 'file', 'file:///ws/%00.ts',
    'file:///ws/xn--bcher-kva.ts', 'file://xn--bcher-kva/share/x', 'file://[::1]/x', 'file://1.2.3.4/x',
];
const browserUris = [
    'coc-file://ws1/src/a.ts', 'coc-file://ws1/', 'coc-file://ws1', 'coc-file:///src/a.ts', 'coc-file://my%20ws/a%20b.ts',
    'coc-file://ws1/a%2Fb.ts', 'coc-file://ws1/%2e%2e/x.ts', 'coc-file://ws1/../x.ts', 'coc-file://ws1/a/../../x.ts',
    'coc-file://ws1/a%zz', 'coc-file://%zz/a', 'coc-file://other/a.ts', 'coc-file://ws1/%C3%BC/%F0%9F%98%80.rs',
    'coc-file://ws1/a%5Cb.ts', 'coc-file://ws1/C:%5Cx.ts', 'coc-file://ws1/%2Fabs.ts', 'coc-file://ws1/a?b#c',
    'coc-file://a%2Fb/x.ts', 'coc-file://%C3%BC%F0%9F%98%80/x', 'file:///ws/a.ts', 'COC-FILE://ws1/a.ts', '',
    'coc-file://ws1//double//slash', 'coc-file://ws1/trailing/', 'coc-file://ws1/semi;colon', 'coc-file://ws1/%00',
    'coc-file://%2541/x.ts', 'coc-file://x%3Fy%23z/a.ts',
];
const externalUris = [
    'coc-lsp-external://abc/stdio.h', 'coc-lsp-external://abc/', 'coc-lsp-external://abc', 'coc-lsp-external:///x',
    'coc-lsp-external://a%20b/c%20d.h', 'coc-lsp-external://abc/a/b', 'coc-lsp-external://abc/x?y', 'coc-lsp-external://%zz/x',
    'coc-lsp-external://abc/%zz', 'coc-lsp-external://abc/x#y', 'xcoc-lsp-external://abc/x', 'coc-lsp-external://%C3%BC/%F0%9F%98%80',
];
const externalInputs = [['abc', 'stdio.h'], ['a b', 'c d.h'], ['ü', '😀.rs'], ['x/y', 'a?b#c'], ['', ''], ["!'()*~", '%']];

const payloads = [
    null, 1, 'file:///ws/a.ts', [], {},
    { textDocument: { uri: 'coc-file://ws1/src/a.ts' }, position: { line: 1, character: 2 } },
    { uri: 'coc-file://ws1/a.ts', targetUri: 'coc-file://ws1/b.ts', other: 'coc-file://ws1/ignored' },
    [{ uri: 'file:///ws/a.ts' }, { targetUri: 'file:///other/b.ts', range: {} }],
    { changes: { 'file:///ws/a.ts': [{ newText: 'x' }] }, documentChanges: [{ textDocument: { uri: 'file:///ws/a.ts', version: 1 } }] },
    { uri: ['coc-file://ws1/a.ts', 'coc-file://ws1/b.ts'] },
    { uri: { nested: 'coc-file://ws1/a.ts', uri: 'coc-file://ws1/c.ts' } },
    { uri: 5, rootUri: null, newUri: true, oldUri: 'coc-file://ws1/old.ts', documentUri: 'coc-file://ws1/d.ts', externalUri: 'coc-file://ws1/e.ts' },
    { uri: 'coc-file://other/a.ts', targetUri: 'coc-file://ws1/b.ts' },
    { a: { uri: 'coc-file://ws1/ok.ts' }, b: { uri: 'https://x/y' }, c: { uri: 'coc-file://ws1/../../etc/passwd' } },
    { 2: { uri: 'coc-file://ws1/two.ts' }, 1: 'one', b: 'bee', a: { uri: 'file:///ws/x.ts' } },
    { items: [{ location: { uri: 'file:///ws/src/a.ts', range: { start: { line: 0, character: 0 } } } }], uri: 'file:///ws' },
    { uri: 'file:///C:/ws/x.ts', targetUri: 'file://server/share/ws/a.ts', u: 1.5, e: 1e21, n: -0, big: 12345678901234567890 },
    { text: 'unicode ü😀 "quotes" \\ \n', uri: 'coc-file://ws1/%C3%BC.ts' },
];

function run(win32) {
    const m = load(win32);
    const roots = win32 ? winRoots : posixRoots;
    const g = {};
    g.browserDocumentUri = [];
    for (const ws of workspaceIds) for (const rel of relatives) {
        g.browserDocumentUri.push({ workspaceId: ws, relativePath: rel, out: m.browserDocumentUri(ws, rel) });
    }
    g.parseBrowserDocumentUri = browserUris.map((uri) => ({ uri, out: m.parseBrowserDocumentUri(uri) ?? null }));
    g.externalResourceUri = externalInputs.map(([id, name]) => ({ resourceId: id, displayName: name, out: m.externalResourceUri(id, name) }));
    g.parseExternalResourceUri = externalUris.map((uri) => ({ uri, out: m.parseExternalResourceUri(uri) ?? null }));
    g.collectUris = payloads.map((value) => ({ value, out: m.collectUris(value) }));
    g.resolveWorkspaceDocument = [];
    for (const root of roots) for (const rel of relatives) {
        const out = m.resolveWorkspaceDocument(root, rel);
        // `pathToFileURL` re-adds a trailing slash unless the resolved path
        // already ends in the host's own `path.sep`; generated off Windows,
        // a drive root (`D:\\`) would get a second one that Windows never adds.
        if (win32 && out.ok && out.absolutePath.endsWith('\\') && out.uri.endsWith('//')) {
            out.uri = out.uri.slice(0, -1);
        }
        g.resolveWorkspaceDocument.push({ root, relativePath: rel, out });
    }
    const candidates = win32
        ? ['C:\\ws', 'c:\\WS\\a', 'C:\\wsx', 'C:\\ws\\..\\x', 'D:\\ws', '\\\\server\\share\\ws\\a', '\\\\server\\share\\other', 'C:/ws/a/b', 'C:\\', 'C:\\ws\\..foo']
        : ['/ws', '/ws/a', '/wsx', '/ws/../x', '/ws/./a/', '/', '/ws/..foo', '/home/u/my repo/x', '/WS/a'];
    g.isInsideRoot = [];
    for (const root of roots) for (const c of candidates) g.isInsideRoot.push({ root, candidate: c, out: m.isInsideRoot(root, c) });
    g.toServerUri = [];
    for (const root of roots) for (const uri of browserUris) {
        for (const ws of ['ws1', 'my ws']) g.toServerUri.push({ uri, workspaceId: ws, root, out: m.toServerUri(uri, ws, root) });
    }
    g.toBrowserUri = [];
    for (const root of roots) for (const uri of fileUris) {
        g.toBrowserUri.push({ uri, workspaceId: 'ws1', root, out: m.toBrowserUri(uri, 'ws1', root) });
        g.toBrowserUri.push({ uri, workspaceId: 'my ws/ü', root, out: m.toBrowserUri(uri, 'my ws/ü', root) });
    }
    g.translateToServer = [];
    g.translateToBrowser = [];
    const external = { 'file:///other/b.ts': 'coc-lsp-external://id1/b.ts', 'file:///ws/a.ts': 'coc-lsp-external://never/a.ts' };
    for (const root of roots) for (const value of payloads) {
        const toServer = m.translateUris(value, (uri) => {
            const mapped = m.toServerUri(uri, 'ws1', root);
            return mapped.ok ? mapped.uri : undefined;
        });
        g.translateToServer.push({ root, workspaceId: 'ws1', value, out: toServer });
        const plain = m.translateUris(value, (uri) => m.toBrowserUri(uri, 'ws1', root));
        g.translateToBrowser.push({ root, workspaceId: 'ws1', value, external: null, out: plain });
        const withExternal = m.translateUris(value, (uri) => {
            const mapped = m.toBrowserUri(uri, 'ws1', root);
            return mapped === uri ? external[uri] ?? uri : mapped;
        });
        g.translateToBrowser.push({ root, workspaceId: 'ws1', value, external, out: withExternal });
    }
    return g;
}

const golden = { posix: run(false), win32: run(true) };
// One case per line keeps the file reviewable.
const sections = Object.entries(golden).map(([flavour, groups]) => {
    const body = Object.entries(groups)
        .map(([name, rows]) => `  ${JSON.stringify(name)}: [\n${rows.map((row) => `   ${JSON.stringify(row)}`).join(',\n')}\n  ]`)
        .join(',\n');
    return ` ${JSON.stringify(flavour)}: {\n${body}\n }`;
});
fs.writeFileSync(out, `{\n${sections.join(',\n')}\n}\n`);

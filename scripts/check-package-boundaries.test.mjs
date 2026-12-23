import assert from 'node:assert/strict';
import { mkdtempSync, mkdirSync, writeFileSync, rmSync, readFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import test from 'node:test';

import {
    baselineObject,
    compare,
    extractReexports,
    extractSpecifiers,
    isExported,
    scan,
    stripComments,
} from './check-package-boundaries.mjs';

const repoRoot = dirname(dirname(fileURLToPath(import.meta.url)));

function write(root, rel, content) {
    const file = join(root, rel);
    mkdirSync(dirname(file), { recursive: true });
    writeFileSync(file, content);
}

function pkg(root, dir, json) {
    write(root, `packages/${dir}/package.json`, JSON.stringify(json));
}

function fixture() {
    const root = mkdtempSync(join(tmpdir(), 'boundaries-'));
    pkg(root, 'coc-core', { name: '@plusplusoneplusplus/coc-core', exports: { '.': './dist/index.js', './platform/path-utils': './dist/platform/path-utils.js' } });
    pkg(root, 'core', { name: '@plusplusoneplusplus/core', exports: { '.': './dist/index.js', './util': './dist/util.js', './features/*': './dist/features/*.js' } });
    pkg(root, 'app', { name: '@plusplusoneplusplus/app' });
    pkg(root, 'coc', { name: '@plusplusoneplusplus/coc' });
    pkg(root, 'coc-api', { name: '@plusplusoneplusplus/coc-api' });
    pkg(root, 'coc-shared', { name: '@plusplusoneplusplus/coc-shared', exports: { './path-utils': './dist/path-utils.js' } });
    pkg(root, 'coc-dashboard', { name: '@plusplusoneplusplus/coc-dashboard' });
    pkg(root, 'sub', { name: '@plusplusoneplusplus/sub' });
    write(root, '.gitmodules', '[submodule "packages/sub"]\n\tpath = packages/sub\n\turl = https://example.invalid/sub.git\n');
    return root;
}

test('stripComments drops comments but keeps strings that look like comments', () => {
    const src = "const u = 'https://x'; // require('a')\n/* import b from 'b' */ const t = `//`;";
    const out = stripComments(src);
    assert.ok(out.includes("'https://x'"));
    assert.ok(out.includes('`//`'));
    assert.ok(!out.includes("require('a')"));
    assert.ok(!out.includes("from 'b'"));
});

test('extractSpecifiers finds every import form', () => {
    const src = [
        "import a from 'a';",
        "import type { B } from 'b';",
        "export * from 'c';",
        "import 'd';",
        "const e = await import('e');",
        "const f = require('f');",
        "vi.mock('g', () => ({}));",
        "require.resolve('h/package.json');",
        "import {\n  x,\n  y,\n} from 'i';",
        "// import z from 'not-me';",
    ].join('\n');
    assert.deepEqual(extractSpecifiers(src).sort(), ['a', 'b', 'c', 'd', 'e', 'f', 'g', 'h/package.json', 'i']);
});

test('extractReexports finds only export-from statements', () => {
    const src = "import a from 'a';\nexport { b } from 'b';\nexport * from 'c';\nexport type { D } from 'd';\nexport const e = 1;";
    assert.deepEqual(extractReexports(src), ['b', 'c', 'd']);
});

test('isExported honours exact keys, patterns and packages without exports', () => {
    const exportsField = { '.': './i.js', './util': './u.js', './features/*': './f/*.js' };
    assert.equal(isExported(exportsField, '.'), true);
    assert.equal(isExported(exportsField, './util'), true);
    assert.equal(isExported(exportsField, './features/a'), true);
    assert.equal(isExported(exportsField, './internal'), false);
    assert.equal(isExported(null, '.'), true);
    assert.equal(isExported(null, './anything'), false);
    assert.equal(isExported(null, './package.json'), true);
    assert.equal(isExported('./index.js', '.'), true);
});

test('scan reports each kind of boundary violation', (t) => {
    const root = fixture();
    t.after(() => rmSync(root, { recursive: true, force: true }));
    write(root, 'packages/app/src/ok.ts', [
        "import { a } from '@plusplusoneplusplus/core';",
        "import { u } from '@plusplusoneplusplus/core/util';",
        "import { f } from '@plusplusoneplusplus/core/features/one';",
        "import pkgJson from '@plusplusoneplusplus/core/package.json';",
        "import { local } from './local';",
        "import x from 'some-external/deep/path';",
    ].join('\n'));
    write(root, 'packages/app/src/bad.ts', [
        "import { a } from '@plusplusoneplusplus/core/dist/index';",
        "import { b } from '@plusplusoneplusplus/core/src/b';",
        "import { c } from '@plusplusoneplusplus/core/internal';",
        "import { d } from '../../core/src/d';",
    ].join('\n'));
    write(root, 'packages/coc-dashboard/src/view.tsx', [
        "import { api } from '@plusplusoneplusplus/coc-api';",
        "import { toForwardSlashes } from '@plusplusoneplusplus/coc-shared/path-utils';",
        "import { obsolete } from '@plusplusoneplusplus/coc-core/platform/path-utils';",
        "import { helper } from './helper';",
        "import { core } from '@plusplusoneplusplus/core';",
        "import { types } from '../../coc/src/server/tasks/task-types';",
        "import { build } from '../scripts/build-helper';",
    ].join('\n'));
    write(root, 'packages/coc/src/server/spa/index.ts', "import { t } from '../tasks/task-types';\n");
    write(root, 'packages/core/src/index.ts', "export { x } from './x';\nexport * from '@plusplusoneplusplus/core';\n");
    write(root, 'packages/app/src/reexport.ts', "export { a } from '@plusplusoneplusplus/core';\n");
    write(root, 'packages/coc/src/server/reexport.ts', "export type { Api } from '@plusplusoneplusplus/coc-api';\n");
    write(root, 'packages/app/dist/skip.js', "require('@plusplusoneplusplus/core/dist/x');\n");
    write(root, 'packages/sub/src/skip.ts', "import x from '../../core/src/x';\n");

    const keys = [...scan(root).keys()].sort();
    assert.deepEqual(keys, [
        'cross-package-reexport packages/app/src/reexport.ts -> @plusplusoneplusplus/core',
        'dist-or-src packages/app/src/bad.ts -> @plusplusoneplusplus/core/dist/index',
        'dist-or-src packages/app/src/bad.ts -> @plusplusoneplusplus/core/src/b',
        'relative-cross-package packages/app/src/bad.ts -> ../../core/src/d',
        'relative-cross-package packages/coc-dashboard/src/view.tsx -> ../../coc/src/server/tasks/task-types',
        'spa-imports-server packages/coc-dashboard/src/view.tsx -> ../scripts/build-helper',
        'spa-node-package packages/coc-dashboard/src/view.tsx -> @plusplusoneplusplus/coc-core/platform/path-utils',
        'spa-node-package packages/coc-dashboard/src/view.tsx -> @plusplusoneplusplus/core',
        'unexported-subpath packages/app/src/bad.ts -> @plusplusoneplusplus/core/internal',
    ]);
});

test('compare fails only on violations beyond the baseline', () => {
    const current = new Map([['rule a -> x', 2], ['rule b -> y', 1]]);
    assert.deepEqual(compare(current, { 'rule a -> x': 2, 'rule b -> y': 1 }), { added: [], removed: [] });
    assert.deepEqual(compare(current, { 'rule a -> x': 1 }), { added: ['rule a -> x', 'rule b -> y'], removed: [] });
    assert.deepEqual(compare(new Map(), { 'rule a -> x': 1 }), { added: [], removed: ['rule a -> x'] });
    assert.deepEqual(baselineObject(current).violations, { 'rule a -> x': 2, 'rule b -> y': 1 });
});

test('the repository has no violations beyond its baseline', () => {
    const baseline = JSON.parse(readFileSync(join(repoRoot, 'scripts', 'package-boundaries-baseline.json'), 'utf8')).violations;
    const { added } = compare(scan(repoRoot), baseline);
    assert.deepEqual(added, []);
});

test('coc-desktop starts coc through its public exports', () => {
    const keys = [...scan(repoRoot).keys()];
    const desktopSrc = keys.filter((k) => k.includes(' packages/coc-desktop/src/'));
    assert.deepEqual(desktopSrc, []);
    const json = JSON.parse(readFileSync(join(repoRoot, 'packages', 'coc', 'package.json'), 'utf8'));
    assert.ok(json.exports['./server'], 'coc exports ./server');
    assert.ok(json.exports['./config'], 'coc exports ./config');
});

test('scan reports coc-native source that imports another workspace package, types included', () => {
    const root = fixture();
    try {
        pkg(root, 'coc-native', { name: '@plusplusoneplusplus/coc-native' });
        write(root, 'packages/coc-native/src/a.ts', "import type { P } from '@plusplusoneplusplus/coc-shared/path-utils';\n");
        write(root, 'packages/coc-native/test/a.test.ts', "import { p } from '@plusplusoneplusplus/coc-shared/path-utils';\n");
        assert.deepEqual([...scan(root).keys()], ['native-imports-package packages/coc-native/src/a.ts -> @plusplusoneplusplus/coc-shared/path-utils']);
    } finally {
        rmSync(root, { recursive: true, force: true });
    }
});

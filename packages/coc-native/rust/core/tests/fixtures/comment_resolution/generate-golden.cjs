#!/usr/bin/env node
// Records what coc's pre-port resolve-prompt renderers answered, as
// golden.json: `buildDocumentResolvePrompt` and `buildDiffResolvePrompt` from
// `packages/coc/src/server/comments/comment-resolution.ts` at commit
// 0501400688, before the Rust port. Run from anywhere inside the repository:
//   node generate-golden.cjs golden.json [commit]
// It reads the file with `git show <commit>:…`, transpiles it with the repo's
// esbuild, and runs the original code unmodified.
'use strict';
const fs = require('fs');
const path = require('path');
const { execFileSync } = require('child_process');

const out = path.resolve(process.argv[2] || 'golden.json');
const COMMIT = process.argv[3] || '0501400688';
const repoRoot = execFileSync('git', ['rev-parse', '--show-toplevel'], { cwd: __dirname, encoding: 'utf8' }).trim();
const esbuild = require(require.resolve('esbuild', { paths: [repoRoot] }));
const source = execFileSync('git', ['show', `${COMMIT}:packages/coc/src/server/comments/comment-resolution.ts`], { cwd: repoRoot, encoding: 'utf8' });
const { code } = esbuild.transformSync(source, { loader: 'ts', format: 'cjs', target: 'node20' });
const mod = { exports: {} };
new Function('require', 'module', 'exports', code)(require, mod, mod.exports);
const { buildDocumentResolvePrompt, buildDiffResolvePrompt } = mod.exports;

const item = (over = {}) => ({ id: 'c1', comment: 'Fix this', replies: [], order: 1, ...over });
const rich = item({
    id: 'rich', location: 'Line 12', selectedText: 'const x = 1;\nconst y = 2;', contextBefore: 'before ', contextAfter: ' after',
    comment: '  Please *rename* `x`  ', author: '  Ada  ', category: ' bug ', tags: [' a ', '', '  ', 'b'],
    previousAiResponse: 'Earlier answer\nwith lines', order: 12,
    replies: [{ author: 'Bob', text: 'Agreed' }, { text: 'anonymous' }, { author: '', text: 'empty author' }, { author: 'Eve', text: '   ' }, { author: 'Z' }],
});
const blanks = item({
    id: 'blank', location: '', selectedText: '', contextBefore: '', contextAfter: '', comment: '   ', author: '   ', category: '',
    tags: [], previousAiResponse: ' \n ', order: 0,
});
const unicode = item({ id: 'ü-ñ', comment: '😀 émoji\u2028line', author: '\u00a0Ann\ufeff', tags: ['\u3000t\u3000'], order: -1, replies: [{ author: 'A', text: '\u0085' }] });
const ordered = [item({ id: 'late', order: 9 }), item({ id: 'early', order: 2 }), item({ id: 'tie-a', order: 5 }), item({ id: 'tie-b', order: 5 }), item({ id: 'neg', order: -3.5 }), item({ id: 'inf', order: Infinity }), item({ id: 'ninf', order: -Infinity })];

const documentCases = [
    { displayPath: 'docs/plan.md', items: [] },
    { displayPath: 'docs/plan.md', absolutePath: '/repo/docs/plan.md', items: [rich] },
    { displayPath: 'n.md', documentContent: '# Title\n\nBody', items: [rich, blanks, unicode], userContext: '  focus on naming  ' },
    { displayPath: 'n.md', documentContent: '', absolutePath: '', items: ordered, userContext: '   ' },
    { displayPath: 'n.md', items: [blanks], userContext: '\u00a0ctx\n' },
];
const diffCases = [
    { files: [], oldRef: 'a', newRef: 'b' },
    { files: [{ filePath: 'x.ts', items: [] }], oldRef: 'a', newRef: 'b' },
    { files: [{ filePath: 'x.ts', items: [] }, { filePath: 'src/y.ts', items: [rich, unicode] }, { filePath: 'z.ts', items: ordered }], oldRef: 'main', newRef: 'HEAD', userContext: 'ctx' },
    { files: [{ filePath: 'only.ts', items: [blanks] }], oldRef: '', newRef: 'abc123' },
];

const golden = {
    document: documentCases.map(input => ({ input, prompt: buildDocumentResolvePrompt(input) })),
    diff: diffCases.map(input => ({ input, prompt: buildDiffResolvePrompt(input) })),
};
// JSON has no Infinity; the replays map these markers back.
const replacer = (_k, v) => (v === Infinity ? 'Infinity' : v === -Infinity ? '-Infinity' : v);
fs.writeFileSync(out, JSON.stringify(golden, replacer, 2) + '\n');
console.log(`wrote ${out}`);

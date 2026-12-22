import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';

import { mergeBindings, parseBindings } from './merge-native-bindings.mjs';

const HEADER = '/* eslint-disable */\n/** Generated. */';
const file = (...blocks) => [HEADER, ...blocks].join('\n\n') + '\n';
const cls = (name, ...members) => `export declare class ${name} {\n${members.map(m => `  ${m}\n`).join('')}}`;
const fn = (name, doc) => `${doc ? `/** ${doc} */\n` : ''}export declare function ${name}(): void`;

test('two branches adding classes next to the same neighbour merge cleanly, in order', () => {
    const base = file(cls('NativeQueueStoreHandle', 'remove(): number'), cls('NativeStatementHandle', 'run(): void'));
    const ours = file(
        cls('NativeQueueStoreHandle', 'remove(): number'),
        `/** Keys. */\n${cls('NativeRepoQueueKeysHandle', 'clear(): void')}`,
        cls('NativeStatementHandle', 'run(): void'),
    );
    const theirs = file(
        cls('NativeQueueStoreHandle', 'remove(): number'),
        cls('NativeSshConnectorCore', 'dispose(now: number): void'),
        cls('NativeStatementHandle', 'run(): void'),
    );
    const { text, conflicts } = mergeBindings(base, ours, theirs);
    assert.equal(conflicts, 0);
    assert.deepEqual(parseBindings(text).blocks.map(b => b.key), [
        'NativeQueueStoreHandle#0', 'NativeRepoQueueKeysHandle#0', 'NativeSshConnectorCore#0', 'NativeStatementHandle#0',
    ]);
    assert.match(text, /\/\*\* Keys\. \*\/\nexport declare class NativeRepoQueueKeysHandle \{\n {2}clear\(\): void\n\}\n\nexport declare class NativeSshConnectorCore/);
});

test('one side changing or removing a block wins over an untouched other side', () => {
    const base = file(fn('a'), fn('b'), fn('c'));
    const ours = file(fn('a', 'changed'), fn('c'));
    const theirs = file(fn('a'), fn('b'), fn('c'), fn('d'));
    const { text, conflicts } = mergeBindings(base, ours, theirs);
    assert.equal(conflicts, 0);
    assert.equal(text, file(fn('a', 'changed'), fn('c'), fn('d')));
});

test('both sides changing one block differently is a conflict with markers', () => {
    const base = file(fn('a'));
    const { text, conflicts } = mergeBindings(base, file(fn('a', 'ours')), file(fn('a', 'theirs')));
    assert.equal(conflicts, 1);
    assert.match(text, /<<<<<<< ours\n\/\*\* ours \*\/[\s\S]*=======\n\/\*\* theirs \*\/[\s\S]*>>>>>>> theirs/);
});

test('repeated names (overloads) are kept apart', () => {
    const base = file(fn('a'), fn('a', 'second'));
    const { text, conflicts } = mergeBindings(base, file(fn('a'), fn('a', 'second'), fn('b')), base);
    assert.equal(conflicts, 0);
    assert.equal(text, file(fn('a'), fn('a', 'second'), fn('b')));
});

test('as a git merge driver: exit 0 and the merged file on a clean merge, git merge-file for other shapes', () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'mnb-'));
    try {
        const script = fileURLToPath(new URL('./merge-native-bindings.mjs', import.meta.url));
        const write = (name, text) => { fs.writeFileSync(path.join(dir, name), text); return path.join(dir, name); };
        const run = (o, a, b) => {
            try {
                execFileSync(process.execPath, [script, o, a, b], { stdio: 'ignore' });
                return 0;
            } catch (error) {
                return error.status;
            }
        };
        const base = file(fn('a'), fn('c'));
        const ours = write('ours', file(fn('a'), fn('b'), fn('c')));
        assert.equal(run(write('base', base), ours, write('theirs', file(fn('a'), fn('c'), fn('d')))), 0);
        assert.equal(fs.readFileSync(ours, 'utf8'), file(fn('a'), fn('b'), fn('c'), fn('d')));

        const plain = write('plain-ours', 'one\ntwo\n');
        assert.equal(run(write('plain-base', 'one\n'), plain, write('plain-theirs', 'one\n')), 0);
        assert.equal(fs.readFileSync(plain, 'utf8'), 'one\ntwo\n');
    } finally {
        fs.rmSync(dir, { recursive: true, force: true });
    }
});

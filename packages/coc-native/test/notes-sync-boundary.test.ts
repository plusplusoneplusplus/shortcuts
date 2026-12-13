/**
 * N-API boundary tests for the notes sync planners.
 *
 * Plan parity with the TypeScript they replaced is pinned by
 * `rust/core/tests/sync_mirror.rs` over `golden.json`. What is only testable
 * here is the crossing: camelCase fields, absent optionals, Buffers in, and
 * the union-merge plan arriving in exactly the shape the old `planUnionMerge`
 * returned.
 */

import * as fs from 'fs';
import * as path from 'path';
import { describe, expect, it } from 'vitest';

import { nativeNotesSyncStatus, planSyncMirror, planSyncUnionMerge } from '../src/notes-sync';

const golden = JSON.parse(fs.readFileSync(
    path.join(__dirname, '..', 'rust', 'core', 'tests', 'fixtures', 'sync_mirror', 'golden.json'),
    'utf8',
));

const EXACT = { caseInsensitive: false, normalizeUnicode: false };
const WINDOWS = { caseInsensitive: true, normalizeUnicode: false };

function file(name: string, size: number, mtimeMs: number) {
    return { name, isDir: false, size, mtimeMs };
}

describe('notes sync planners', () => {
    it('reports the capability as loaded', () => {
        expect(nativeNotesSyncStatus().loaded).toBe(true);
    });

    it('returns mirror steps with only the fields each kind uses', () => {
        const ops = planSyncMirror({
            src: [
                file('new.md', 1, 10),
                file('same.md', 2, 10.4),
                file('touched.md', 3, 20),
                { name: 'dir', isDir: true, size: 4096, mtimeMs: 1, children: [file('x.md', 1, 1)] },
            ],
            dest: [file('same.md', 2, 10.9), file('touched.md', 3, 10), file('gone.md', 1, 1)],
            ignore: ['.git'],
            mirrorDeletes: true,
            srcNames: EXACT,
            destNames: EXACT,
        });
        expect(ops.map(op => ({ ...op }))).toEqual([
            { kind: 'mkdir', path: '' },
            { kind: 'remove', path: 'gone.md', recursive: false },
            { kind: 'copy', path: 'new.md', src: 'new.md', compare: false },
            { kind: 'copy', path: 'touched.md', src: 'touched.md', compare: true },
            { kind: 'mkdir', path: 'dir' },
            { kind: 'copy', path: 'dir/x.md', src: 'dir/x.md', compare: false },
        ]);
    });

    it('treats an absent root as missing and folds names per volume', () => {
        expect(planSyncMirror({
            dest: [file('Note.md', 1, 1), file('other.md', 1, 1)],
            ignore: [],
            mirrorDeletes: true,
            preserveNewerThanMs: 1,
            srcNames: EXACT,
            destNames: EXACT,
        })).toEqual([{ kind: 'mkdir', path: '' }]);

        expect(planSyncMirror({
            src: [file('note.md', 1, 1)],
            dest: [file('Note.md', 1, 1)],
            ignore: [],
            mirrorDeletes: true,
            srcNames: WINDOWS,
            destNames: WINDOWS,
        })).toEqual([{ kind: 'mkdir', path: '' }]);
    });

    it('returns the union-merge plan the TypeScript planner returned', () => {
        for (const c of golden.unionMerge) {
            const tree = (pairs: [string, string][]) => new Map(pairs.map(([p, b]) => [p, Buffer.from(b, 'base64')]));
            expect(planSyncUnionMerge(tree(c.local), tree(c.remote)), c.name).toEqual(c.plan);
        }
    });
});

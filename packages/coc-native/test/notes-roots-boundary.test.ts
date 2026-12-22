/**
 * N-API boundary test for notes roots and task roots.
 *
 * Replays `rust/core/tests/fixtures/notes_roots/golden.json` (recorded from
 * the pre-port `notes-root-resolver.ts`, `notes-roots-ops.ts` and
 * `task-root-resolver.ts`) through the TypeScript wrapper: the path-only
 * cases in both `path` flavours, and the real temp-directory scenarios with
 * this host's rules. The in-memory file system scenarios replay in Rust only
 * (`rust/core/tests/notes_roots.rs`).
 */

import * as fs from 'fs';
import { createRequire } from 'module';
import * as os from 'os';
import * as path from 'path';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';

import * as notesRoots from '../src/notes-roots';

/* eslint-disable @typescript-eslint/no-explicit-any */
const fixtures = path.join(__dirname, '..', 'rust', 'core', 'tests', 'fixtures', 'notes_roots');
const golden: any = JSON.parse(fs.readFileSync(path.join(fixtures, 'golden.json'), 'utf8'));
const scenarios: any = createRequire(__filename)(path.join(fixtures, 'scenarios.cjs'));

const hostFlavour = process.platform === 'win32' ? 'win32' : 'posix';
const platformOf = (flavour: string): NodeJS.Platform => (flavour === 'win32' ? 'win32' : 'linux');

function pure(record: any): unknown {
    const [a0, a1] = record.args;
    const platform = platformOf(record.flavour);
    switch (record.fn) {
        case 'resolveTaskRoot': return notesRoots.resolveTaskRoot(a0, platform);
        case 'resolveAllTaskRoots': return notesRoots.resolveAllTaskRoots(a0, a1, platform);
        case 'taskRootPathComparisonKey':
            // The wrapper keeps the TypeScript signature (host `path`, platform
            // only picks lowercasing); the other flavour goes to the binding.
            return record.flavour === hostFlavour
                ? notesRoots.taskRootPathComparisonKey(a0, a1)
                : notesRoots.loadNativeNotesRoots().taskRootPathComparisonKey(a0, a1 === 'win32', record.flavour === 'win32');
        case 'validateNotesRootPath': return notesRoots.validateNotesRootPath(a0) ?? null;
        case 'encodeRootPath': return notesRoots.encodeRootPath(a0);
        default: throw new Error(`unknown fn ${record.fn}`);
    }
}

describe('notes roots: path-only golden', () => {
    it('matches every recorded case in both flavours', () => {
        expect(golden.pure.length).toBeGreaterThan(300);
        for (const record of golden.pure) {
            expect(pure(record), `${record.fn} ${record.flavour} ${JSON.stringify(record.args)}`).toEqual(record.result);
        }
    });

    it('keeps the root list limit and ids in step with the core', () => {
        expect(notesRoots.loadNativeNotesRoots().maxAdditionalNotesRoots()).toBe(notesRoots.MAX_ADDITIONAL_NOTES_ROOTS);
        expect(notesRoots.DEFAULT_ROOT_ID).toBe('default');
        for (const id of golden.ids) expect(id.rootId.startsWith(notesRoots.TASK_DERIVED_ROOT_ID_PREFIX)).toBe(true);
    });

    it('answers isRootResolveError by shape', () => {
        expect(notesRoots.isRootResolveError({ error: 'x', statusCode: 400 })).toBe(true);
        expect(notesRoots.isRootResolveError({ absolutePath: '/a', isDefault: true, rootId: 'default' })).toBe(false);
    });
});

describe('notes roots: host scenarios', () => {
    let scratch = '';
    beforeAll(() => {
        scratch = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), 'coc-notes-roots-boundary-')));
    });
    afterAll(() => fs.rmSync(scratch, { recursive: true, force: true }));

    const wrapper = {
        taskRoots: notesRoots,
        resolver: notesRoots,
        ops: notesRoots,
    };

    for (const scenario of golden.host) {
        it(scenario.name, async () => {
            const root = path.join(scratch, scenario.name);
            fs.mkdirSync(root, { recursive: true });
            try {
                scenarios.materialize(root, scenario.setup);
            } catch (err) {
                // Windows without symlink privilege.
                if (scenario.needsSymlinks) return;
                throw err;
            }
            const ids: string[] = [];
            const workspaces = scenario.workspaces.map((w: any) => ({ ...w, rootPath: scenarios.resolveArgs(w.rootPath, root) }));
            const calls = scenario.records.map((r: any) => ({ fn: r.fn, args: r.args }));
            const records = await scenarios.runCalls(
                wrapper, {}, path.join(root, 'data'), workspaces, calls,
                (a: unknown) => scenarios.resolveArgs(a, root),
                (r: unknown) => scenarios.normalize(r, root, ids),
            );
            expect(records).toEqual(scenario.records);
        });
    }
});

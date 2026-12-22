/**
 * N-API boundary test for the notes folder's git repository.
 *
 * Replays `rust/core/tests/fixtures/notes_git/golden.json` (recorded from the
 * pre-port `NotesGitService` and `notesGitOps`) through the TypeScript
 * wrapper against real repositories, with the fixture's isolated git
 * environment, setup steps, snapshot and normalization.
 */

import * as fs from 'fs';
import { createRequire } from 'module';
import * as os from 'os';
import * as path from 'path';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';

import { NotesGitError, notesGitRepo } from '../src/notes-git';

/* eslint-disable @typescript-eslint/no-explicit-any */
const fixtures = path.join(__dirname, '..', 'rust', 'core', 'tests', 'fixtures', 'notes_git');
const golden: any = JSON.parse(fs.readFileSync(path.join(fixtures, 'golden.json'), 'utf8'));
const replayEnv: any = JSON.parse(fs.readFileSync(path.join(fixtures, 'replay-env.json'), 'utf8'));
const helpers: any = createRequire(__filename)(path.join(fixtures, 'replay-helpers.cjs'));

let scratch = '';
const saved: Record<string, string | undefined> = {};

beforeAll(() => {
    scratch = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), 'coc-notes-git-boundary-')));
    const config = path.join(scratch, 'gitconfig');
    fs.writeFileSync(config, replayEnv.globalConfig);
    const env = { ...replayEnv.env, GIT_CONFIG_GLOBAL: config };
    for (const [k, v] of Object.entries(env)) {
        saved[k] = process.env[k];
        process.env[k] = v as string;
    }
});

afterAll(() => {
    for (const [k, v] of Object.entries(saved)) {
        if (v === undefined) delete process.env[k];
        else process.env[k] = v;
    }
    fs.rmSync(scratch, { recursive: true, force: true });
});

async function call(root: string, fn: string, args: any[], hashes: string[]): Promise<unknown> {
    const a = args.map(v => (typeof v === 'string' ? helpers.resolveArg(v, root, hashes) : v));
    const repo = notesGitRepo(helpers.dirOf(root, 'notes'));
    switch (fn) {
        case 'status': return repo.status();
        case 'log': return repo.log(a[0], a[1]);
        case 'fileLog': return repo.fileLog(a[0], a[1]);
        case 'diff': return repo.diff(a[0] ?? undefined);
        case 'readRevision': return repo.readRevision(a[0], a[1]);
        case 'init': return repo.init();
        case 'deinit': return repo.deinit();
        case 'commit': return repo.commit(a[0] ?? undefined, a[1] ?? undefined);
        case 'restoreFile': return repo.restoreFile(a[0], a[1]);
        case 'sync': return repo.sync(a[0], a[1]);
        case 'resetFromOrigin': return repo.resetFromOrigin(a[0], a[1]);
        default: throw new Error(`unknown call ${fn}`);
    }
}

describe('notes git golden replay', { timeout: 180_000 }, () => {
    for (const scenario of golden.scenarios) {
        it(scenario.name, async () => {
            const root = path.join(scratch, scenario.name);
            fs.mkdirSync(root, { recursive: true });
            const hashes: string[] = [];
            const records: unknown[] = [];
            for (const step of scenario.steps) {
                if (step.do === 'call') {
                    let rec;
                    try {
                        rec = { ok: (await call(root, step.fn, step.args, hashes)) ?? null };
                    } catch (err: any) {
                        rec = { err: { status: err instanceof NotesGitError ? err.status : null, message: err.message } };
                    }
                    records.push(helpers.normalize(rec, root, hashes));
                } else if (step.do === 'snapshot') {
                    records.push(helpers.normalize(helpers.snapshot(root), root, hashes));
                } else {
                    helpers.runSetup(root, step);
                }
            }
            expect(records).toEqual(scenario.records);
        });
    }
});

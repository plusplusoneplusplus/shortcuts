/**
 * N-API boundary tests for the notes sync reconcile, conflict and git kernels.
 *
 * Replays `rust/core/tests/fixtures/sync_reconcile/golden.json` (recorded from
 * the pre-port TypeScript) through the TypeScript wrapper: markers, tree
 * reads and the merge write-back on real temp directories, the texts, and the
 * AI answer checks through a fake invoker. The scripted git cases are replayed
 * in Rust; here `runSyncGit` runs against a real repository to pin the
 * answer's shape and the error text.
 */

import { execFileSync } from 'child_process';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { afterEach, describe, expect, it } from 'vitest';

import {
    applySyncMergePlan,
    buildSyncConflictBlob,
    isNotesTreeNonEmpty,
    isUnrelatedHistoriesError,
    planSyncUnionMerge,
    readSyncReconcileMarker,
    readSyncResolutionMarker,
    resolveSyncConflictSimple,
    resolveSyncConflictWithAI,
    runSyncGit,
    scanSyncTree,
    shouldReconcileSync,
    summarizeSyncMergePlan,
    SYNC_RECONCILE_MARKER_NAME,
    SYNC_RESOLUTION_MARKER_NAME,
    syncReconcileCommitMessage,
    syncResolutionCommitMessage,
    syncResolutionStrategyLabel,
    writeSyncReconcileMarker,
    writeSyncResolutionMarker,
} from '../src/notes-sync';

/* eslint-disable @typescript-eslint/no-explicit-any */
const golden: any = JSON.parse(fs.readFileSync(
    path.join(__dirname, '..', 'rust', 'core', 'tests', 'fixtures', 'sync_reconcile', 'golden.json'),
    'utf8',
));

const roots: string[] = [];
function tmp(): string {
    const root = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), 'coc-sync-boundary-')));
    roots.push(root);
    return root;
}
afterEach(() => {
    for (const root of roots.splice(0)) fs.rmSync(root, { recursive: true, force: true });
});

const fromB64 = (s: string) => Buffer.from(s, 'base64');
const toMap = (pairs: [string, string][]) => new Map(pairs.map(([p, b]) => [p, fromB64(b)]));

function buildTree(root: string, spec: any[]) {
    for (const e of spec) {
        const abs = path.join(root, ...e.path.split('/'));
        fs.mkdirSync(path.dirname(abs), { recursive: true });
        if (e.kind === 'dir') fs.mkdirSync(abs, { recursive: true });
        else if (e.kind === 'symlink') fs.symlinkSync(e.target, abs);
        else fs.writeFileSync(abs, fromB64(e.content));
    }
}

function readTree(root: string): any[] {
    const out: any[] = [];
    const walk = (dir: string, prefix: string) => {
        for (const name of fs.readdirSync(dir).sort()) {
            const abs = path.join(dir, name);
            const rel = prefix ? `${prefix}/${name}` : name;
            if (fs.lstatSync(abs).isDirectory()) {
                out.push({ path: rel, kind: 'dir' });
                walk(abs, rel);
            } else {
                out.push({ path: rel, kind: 'file', content: fs.readFileSync(abs).toString('base64') });
            }
        }
    };
    walk(root, '');
    return out;
}

describe('sync markers', () => {
    it('reads reconcile markers as the TypeScript did, key order included', async () => {
        for (const c of golden.reconcileMarkerRead) {
            const root = tmp();
            if (c.bytes !== null) {
                fs.mkdirSync(path.join(root, '.git'));
                fs.writeFileSync(path.join(root, '.git', SYNC_RECONCILE_MARKER_NAME), fromB64(c.bytes));
            }
            const actual = await readSyncReconcileMarker(root);
            expect(JSON.stringify(actual), c.name).toBe(JSON.stringify(c.result));
        }
    });

    it('reads resolution markers as the TypeScript did', async () => {
        for (const c of golden.resolutionMarkerRead) {
            const root = tmp();
            if (c.bytes !== null) {
                fs.mkdirSync(path.join(root, '.git'));
                fs.writeFileSync(path.join(root, '.git', SYNC_RESOLUTION_MARKER_NAME), fromB64(c.bytes));
            }
            expect(JSON.stringify(await readSyncResolutionMarker(root)), c.name).toBe(JSON.stringify(c.result));
        }
    });

    it('writes both markers byte for byte, leaving no temp file', async () => {
        const cases = [
            ...golden.reconcileMarkerWrite.map((c: any) => ({ ...c, name: SYNC_RECONCILE_MARKER_NAME, write: writeSyncReconcileMarker })),
            ...golden.resolutionMarkerWrite.map((c: any) => ({ ...c, name: SYNC_RESOLUTION_MARKER_NAME, write: writeSyncResolutionMarker })),
        ];
        for (const c of cases) {
            const root = tmp();
            if (c.preexisting) {
                fs.mkdirSync(path.join(root, '.git'));
                fs.writeFileSync(path.join(root, '.git', c.name), 'old');
            }
            await c.write(root, c.marker);
            expect(fs.readFileSync(path.join(root, '.git', c.name), 'utf8')).toBe(c.text);
            expect(fs.readdirSync(path.join(root, '.git')).sort()).toEqual(c.files);
        }
    });
});

describe('sync decisions and texts', () => {
    it('matches the predicates', () => {
        for (const c of golden.unrelatedHistories) expect(isUnrelatedHistoriesError(c.message), c.message).toBe(c.result);
        for (const c of golden.shouldReconcile) expect(shouldReconcileSync(c)).toBe(c.result);
    });

    it('matches the commit messages and summaries, key order included', () => {
        for (const c of golden.plans) {
            const local = toMap(c.local);
            const remote = toMap(c.remote);
            const plan = planSyncUnionMerge(local, remote);
            expect(syncReconcileCommitMessage({ localCount: local.size, remoteCount: remote.size, plan })).toBe(c.commitMessage);
            expect(JSON.stringify(summarizeSyncMergePlan(plan, 'sync-backup/tag'))).toBe(JSON.stringify(c.summary));
            expect(JSON.stringify(summarizeSyncMergePlan(plan, null))).toBe(JSON.stringify(c.summaryWithoutTag));
        }
        for (const c of golden.resolutionCommitMessage) expect(syncResolutionCommitMessage(c.files)).toBe(c.message);
        for (const c of golden.resolutionStrategyLabel) expect(syncResolutionStrategyLabel(c.strategy)).toBe(c.label);
    });

    it('matches the conflict texts', () => {
        for (const c of golden.conflictBlob) expect(buildSyncConflictBlob(c.local, c.remote)).toBe(c.blob);
        for (const c of golden.resolveConflictSimple) expect(resolveSyncConflictSimple(c.content)).toBe(c.result);
    });

    it('sends the same prompt and accepts or refuses the same AI answers', async () => {
        for (const c of golden.ai) {
            let prompt: string | null = null;
            const invoke = async (p: string) => { prompt = p; return c.response; };
            const outcome = await resolveSyncConflictWithAI(invoke, c.fileName, c.content).then(
                resolved => ({ resolved }),
                (error: Error) => ({ error: error.message }),
            );
            expect(prompt).toBe(c.prompt);
            expect(outcome, JSON.stringify(c.response)).toEqual('resolved' in c ? { resolved: c.resolved } : { error: c.error });
        }
    });

    it('passes an invoker rejection through untouched', async () => {
        const boom = new Error('offline');
        await expect(resolveSyncConflictWithAI(async () => { throw boom; }, 'a.md', 'c')).rejects.toBe(boom);
    });
});

describe('sync trees', () => {
    it('reads trees as the TypeScript did', async () => {
        for (const c of golden.trees) {
            if (c.unixOnly && process.platform === 'win32') continue;
            const root = path.join(tmp(), 'notes');
            if (c.tree) { fs.mkdirSync(root); buildTree(root, c.tree); }
            const ignore = c.ignore ? new Set<string>(c.ignore) : undefined;
            expect(await isNotesTreeNonEmpty(root, ignore), c.name).toBe(c.nonEmpty);
            const files = [...await scanSyncTree(root, ignore)]
                .map(([p, b]) => [p, b.toString('base64')])
                .sort((x, y) => (x[0] < y[0] ? -1 : x[0] > y[0] ? 1 : 0));
            expect(files, c.name).toEqual(c.files);
        }
    });

    it('writes merged trees as the TypeScript did', async () => {
        for (const c of golden.apply) {
            const root = tmp();
            buildTree(root, c.before);
            const local = toMap(c.local);
            const remote = toMap(c.remote);
            const calls: [string, string][] = [];
            const { written } = await applySyncMergePlan({
                destDir: root,
                plan: planSyncUnionMerge(local, remote),
                local,
                remote,
                resolveText: async (p, blob) => { calls.push([p, blob]); return `[${p}]\n${resolveSyncConflictSimple(blob)}`; },
            });
            expect(calls, c.name).toEqual(c.resolverCalls);
            expect(written, c.name).toEqual(c.written);
            expect(readTree(root), c.name).toEqual(c.after);
        }
    });

    it('writes the entries before a failing resolver, then rethrows', async () => {
        const root = tmp();
        const local = new Map([['a.md', Buffer.from('A')], ['b.md', Buffer.from('mine')], ['c.md', Buffer.from('C')]]);
        const remote = new Map([['b.md', Buffer.from('theirs')]]);
        const boom = new Error('resolver failed');
        await expect(applySyncMergePlan({
            destDir: root, plan: planSyncUnionMerge(local, remote), local, remote,
            resolveText: async () => { throw boom; },
        })).rejects.toBe(boom);
        expect(fs.readdirSync(root)).toEqual(['a.md']);
    });
});

describe('sync git', () => {
    const git = (args: string[], cwd: string) =>
        execFileSync('git', args, { cwd, encoding: 'utf8', env: { ...process.env, GIT_AUTHOR_NAME: 't', GIT_AUTHOR_EMAIL: 't@example.test', GIT_COMMITTER_NAME: 't', GIT_COMMITTER_EMAIL: 't@example.test' } }).trim();

    it('answers each operation in its own field', async () => {
        const root = tmp();
        expect(await runSyncGit(root, { op: 'isUsable' })).toMatchObject({ flag: false });

        git(['init', '-q', '-b', 'main'], root);
        git(['config', 'core.autocrlf', 'false'], root);
        fs.writeFileSync(path.join(root, 'a.md'), 'A\n');
        fs.mkdirSync(path.join(root, 'n'));
        fs.writeFileSync(path.join(root, 'n', 'b.bin'), Buffer.from([0, 1, 2]));
        fs.writeFileSync(path.join(root, '.lock'), '1');
        expect((await runSyncGit(root, { op: 'stageAll', ignore: ['.git', '.lock'] })).flag).toBe(true);
        git(['commit', '-q', '-m', 'init'], root);

        expect((await runSyncGit(root, { op: 'isUsable' })).flag).toBe(true);
        const head = (await runSyncGit(root, { op: 'headSha' })).text;
        expect(head).toBe(git(['rev-parse', 'HEAD'], root));
        const { tree } = await runSyncGit(root, { op: 'readTree', rev: head!, ignore: ['.git', '.lock'] });
        expect(tree!.map(f => [f.path, Buffer.from(f.bytes).toString('base64')])).toEqual([
            ['a.md', Buffer.from('A\n').toString('base64')],
            ['n/b.bin', Buffer.from([0, 1, 2]).toString('base64')],
        ]);
        expect((await runSyncGit(root, { op: 'conflictedFiles' })).files).toEqual([]);
        expect((await runSyncGit(root, { op: 'ensureRemote', remote: '/nowhere.git' })).remoteChange).toBe('added');
        expect((await runSyncGit(root, { op: 'ensureRemote', remote: '/nowhere.git' })).remoteChange).toBe('unchanged');
        expect((await runSyncGit(root, { op: 'hasRemoteCommits' })).flag).toBe(false);
        expect((await runSyncGit(root, { op: 'defaultBranch' })).text ?? null).toBeNull();
        expect((await runSyncGit(root, { op: 'pull' })).flag).toBe(false);
    }, 60_000);

    it('rejects with git’s own failure text', async () => {
        const root = tmp();
        git(['init', '-q', '-b', 'main'], root);
        await expect(runSyncGit(root, { op: 'headSha' })).rejects.toThrow(/^git rev-parse HEAD failed: /);
        await expect(runSyncGit(root, { op: 'commit' })).rejects.toThrow('sync git commit: missing message');
        await expect(runSyncGit(root, { op: 'nope' })).rejects.toThrow('unknown sync git op: nope');
    }, 60_000);
});

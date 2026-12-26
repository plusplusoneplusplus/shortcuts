/**
 * GitService: status, diffs, history, branches and the Run ops, checked on a
 * small temp git repo the suite builds and adds to the server:
 *
 *   origin (bare)  <- main pushed at "Add feature"
 *   main:    Initial commit -> Add feature -> Add notes   (one commit ahead)
 *   feature: at "Add feature"
 *   working tree: src/a.txt modified, staged.txt staged (new), untracked.txt
 *
 * Checks that need no particular repo (error codes, paging and shape rules)
 * also run on a target that can't add a folder, against the first repo it
 * lists whose status it can read.
 */
import { execFileSync } from 'child_process';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { timestampDate } from '@bufbuild/protobuf/wkt';
import { Code } from '@connectrpc/connect';
import { ChangeStage, FileStatus, GitService, ProjectService } from '@plusplusoneplusplus/coc-api';
import { conformanceTargets, gapReason, type AddedRepo, type ConformanceTarget } from './targets';
import { expectCode, itUnlessGap, uniqueLabel } from './helpers';

const SHA = /^[0-9a-f]{40}$/;
const UNKNOWN_REPO = 'repo-that-does-not-exist';

function git(cwd: string, ...args: string[]): string {
    return execFileSync('git', args, {
        cwd,
        encoding: 'utf8',
        env: {
            ...process.env,
            GIT_AUTHOR_NAME: 'Conformance', GIT_AUTHOR_EMAIL: 'conformance@example.com',
            GIT_COMMITTER_NAME: 'Conformance', GIT_COMMITTER_EMAIL: 'conformance@example.com',
            GIT_CONFIG_NOSYSTEM: '1', HOME: cwd,
        },
    }).trim();
}

interface TempRepo { root: string; remote: string; shas: { initial: string; feature: string; notes: string } }

/** Builds the repo described at the top of this file under a new temp folder. */
function makeTempRepo(): TempRepo {
    const base = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'coc-conformance-git-')));
    const remote = path.join(base, 'origin.git');
    const root = path.join(base, 'repo');
    fs.mkdirSync(root);
    git(base, 'init', '--bare', '-q', '-b', 'main', remote);
    git(root, 'init', '-q', '-b', 'main');
    git(root, 'config', 'user.name', 'Conformance');
    git(root, 'config', 'user.email', 'conformance@example.com');
    git(root, 'config', 'commit.gpgsign', 'false');
    git(root, 'remote', 'add', 'origin', remote);
    const write = (rel: string, text: string) => {
        fs.mkdirSync(path.dirname(path.join(root, rel)), { recursive: true });
        fs.writeFileSync(path.join(root, rel), text);
    };

    write('README.md', '# temp\n');
    write('src/a.txt', 'one\ntwo\nthree\n');
    git(root, 'add', '-A');
    git(root, 'commit', '-q', '-m', 'Initial commit');
    const initial = git(root, 'rev-parse', 'HEAD');

    write('README.md', '# temp\n\nA feature.\n');
    git(root, 'commit', '-q', '-am', 'Add feature\n\nWhy the feature exists.');
    const feature = git(root, 'rev-parse', 'HEAD');
    git(root, 'push', '-q', '-u', 'origin', 'main');
    git(root, 'branch', 'feature');

    write('notes.md', 'notes\n');
    git(root, 'add', 'notes.md');
    git(root, 'commit', '-q', '-m', 'Add notes');
    const notes = git(root, 'rev-parse', 'HEAD');

    write('src/a.txt', 'one\nTWO\nthree\nfour\n');
    write('staged.txt', 'staged\n');
    git(root, 'add', 'staged.txt');
    write('untracked.txt', 'first\nsecond\n');
    return { root, remote, shas: { initial, feature, notes } };
}

describe.each(conformanceTargets())('GitService ($name)', (factory) => {
    const realGit = gapReason(factory, 'realGit');
    const onServer = itUnlessGap(factory, 'git');
    const itGit = itUnlessGap(factory, 'git', 'realGit');
    let t: ConformanceTarget;
    let temp: TempRepo | undefined;
    let added: AddedRepo | undefined;
    /** The repo the checks run on: the temp repo, or one the target already has. */
    let repoId: string;

    beforeAll(async () => {
        t = await factory.start();
        if (!realGit) {
            if (!t.addRepo) {throw new Error(`${t.name} can't add a repo; give it a realGit gap`);}
            temp = makeTempRepo();
            added = await t.addRepo(temp.root, uniqueLabel('conformance-git'));
            repoId = added.id;
            return;
        }
        const { repos } = await t.client(ProjectService).listRepos({});
        for (const r of repos) {
            if (await t.client(GitService).getStatus({ repoId: r.id }).then(() => true, () => false)) { repoId = r.id; break; }
        }
        if (!repoId) {throw new Error(`${t.name} lists no repo GitService can read`);}
    });
    afterAll(async () => {
        await added?.remove();
        await t?.close();
        if (temp) {fs.rmSync(path.dirname(temp.root), { recursive: true, force: true });}
    });

    const client = () => t.client(GitService);

    describe('on any repo', () => {
        onServer('reads status with every change listed once per stage', async () => {
            const status = await client().getStatus({ repoId });
            expect(status.branch !== '' || SHA.test(status.detachedSha)).toBe(true);
            expect(status.ahead).toBeGreaterThanOrEqual(0);
            expect(status.behind).toBeGreaterThanOrEqual(0);
            const keys = status.changes.map(c => `${c.stage}:${c.path}`);
            expect(new Set(keys).size).toBe(keys.length);
            for (const c of status.changes) {
                expect(c.path).not.toBe('');
                expect(c.path.startsWith('/')).toBe(false);
                expect(c.status).not.toBe(FileStatus.UNSPECIFIED);
                expect(c.stage).not.toBe(ChangeStage.UNSPECIFIED);
                expect(c.stage === ChangeStage.UNTRACKED).toBe(c.status === FileStatus.UNTRACKED);
            }
        });

        onServer('pages history with an opaque token until it runs out', async () => {
            const all = await client().listCommits({ repoId, pageSize: 200 });
            expect(all.commits.length).toBeGreaterThan(0);
            expect(all.unpushedCount).toBeGreaterThanOrEqual(0);
            for (const c of all.commits) {
                expect(c.sha).toMatch(SHA);
                expect(c.sha.startsWith(c.shortSha)).toBe(true);
                expect(c.shortSha.length).toBeGreaterThanOrEqual(4);
                expect(c.subject).not.toBe('');
                expect(c.committedAt).toBeDefined();
            }
            const paged: string[] = [];
            let pageToken = '';
            for (let i = 0; i < 100; i++) {
                const page = await client().listCommits({ repoId, pageSize: 1, pageToken });
                expect(page.commits.length).toBe(1);
                paged.push(page.commits[0].sha);
                pageToken = page.nextPageToken;
                if (!pageToken) {break;}
            }
            expect(paged).toEqual(all.commits.map(c => c.sha));
        });

        onServer('reads the newest commit by its sha and by its short sha', async () => {
            const [head] = (await client().listCommits({ repoId, pageSize: 1 })).commits;
            const full = await client().getCommit({ repoId, sha: head.sha });
            expect(full.commit?.sha).toBe(head.sha);
            expect(full.commit?.subject).toBe(head.subject);
            for (const f of full.files) {expect(f.stage).toBe(ChangeStage.UNSPECIFIED);}
            expect((await client().getCommit({ repoId, sha: head.shortSha })).commit?.sha).toBe(head.sha);
        });

        onServer('lists local branches with exactly one current, and remote ones apart', async () => {
            const local = (await client().listBranches({ repoId })).branches;
            expect(local.length).toBeGreaterThan(0);
            expect(local.every(b => !b.remote)).toBe(true);
            expect(local.filter(b => b.current)).toHaveLength(1);
            const remote = (await client().listBranches({ repoId, remote: true })).branches;
            expect(remote.every(b => b.remote && !b.current)).toBe(true);
        });
    });

    describe('errors', () => {
        onServer('answers not_found for an unknown repo on every call', async () => {
            const c = client();
            await expectCode(c.getStatus({ repoId: UNKNOWN_REPO }), Code.NotFound);
            await expectCode(c.diff({ repoId: UNKNOWN_REPO, path: 'a', source: { case: 'stage', value: ChangeStage.UNSTAGED } }), Code.NotFound);
            await expectCode(c.listCommits({ repoId: UNKNOWN_REPO }), Code.NotFound);
            await expectCode(c.getCommit({ repoId: UNKNOWN_REPO, sha: 'abcdef1' }), Code.NotFound);
            await expectCode(c.listBranches({ repoId: UNKNOWN_REPO }), Code.NotFound);
            await expectCode(c.run({ repoId: UNKNOWN_REPO, op: { case: 'fetch', value: {} } }), Code.NotFound);
        });

        itUnlessGap(factory, 'git', 'gitEmptyRepoId')('answers invalid_argument for an empty repo_id', async () => {
            const c = client();
            await expectCode(c.getStatus({ repoId: '' }), Code.InvalidArgument);
            await expectCode(c.listCommits({ repoId: '' }), Code.InvalidArgument);
            await expectCode(c.listBranches({ repoId: '' }), Code.InvalidArgument);
            await expectCode(c.run({ repoId: '', op: { case: 'fetch', value: {} } }), Code.InvalidArgument);
        });

        onServer('answers invalid_argument for a clone without a url or parent_dir', async () => {
            const c = client();
            await expectCode(c.run({ repoId: '', op: { case: 'clone', value: { url: '', parentDir: '/tmp', dirName: '' } } }), Code.InvalidArgument);
            await expectCode(c.run({ repoId: '', op: { case: 'clone', value: { url: 'https://example.com/a.git', parentDir: ' ', dirName: '' } } }), Code.InvalidArgument);
        });

        onServer('answers not_found for a commit that is not a sha', async () => {
            await expectCode(client().getCommit({ repoId, sha: '../x' }), Code.NotFound);
            await expectCode(client().getCommit({ repoId, sha: '' }), Code.NotFound);
        });

        onServer('answers not_found for a well-formed sha that is not in the repo', async () => {
            await expectCode(client().getCommit({ repoId, sha: 'f'.repeat(40) }), Code.NotFound);
        });

        itUnlessGap(factory, 'git', 'gitDiffEmptyPath')('answers invalid_argument for a diff with no path', async () => {
            await expectCode(client().diff({ repoId, path: '', source: { case: 'stage', value: ChangeStage.UNSTAGED } }), Code.InvalidArgument);
        });

        onServer('answers invalid_argument for a Run with no op or missing fields, before changing anything', async () => {
            const c = client();
            const before = await c.getStatus({ repoId });
            await expectCode(c.run({ repoId }), Code.InvalidArgument);
            await expectCode(c.run({ repoId, op: { case: 'commit', value: { message: '  ' } } }), Code.InvalidArgument);
            await expectCode(c.run({ repoId, op: { case: 'amend', value: { title: '' } } }), Code.InvalidArgument);
            await expectCode(c.run({ repoId, op: { case: 'branchCreate', value: { name: ' ' } } }), Code.InvalidArgument);
            await expectCode(c.run({ repoId, op: { case: 'branchSwitch', value: '' } }), Code.InvalidArgument);
            await expectCode(c.run({ repoId, op: { case: 'branchRename', value: { oldName: '', newName: 'x' } } }), Code.InvalidArgument);
            await expectCode(c.run({ repoId, op: { case: 'branchDelete', value: { name: '' } } }), Code.InvalidArgument);
            await expectCode(c.run({ repoId, op: { case: 'merge', value: '' } }), Code.InvalidArgument);
            await expectCode(c.run({ repoId, op: { case: 'reset', value: { sha: '' } } }), Code.InvalidArgument);
            await expectCode(c.run({ repoId, op: { case: 'cherryPick', value: { shas: [] } } }), Code.InvalidArgument);
            const after = await c.getStatus({ repoId });
            expect(after.changes).toEqual(before.changes);
            expect(after.branch).toBe(before.branch);
        });

        itUnlessGap(factory, 'git', 'gitRunEmptyPaths')('answers invalid_argument for path ops with no paths', async () => {
            const c = client();
            await expectCode(c.run({ repoId, op: { case: 'discard', value: { paths: [] } } }), Code.InvalidArgument);
            await expectCode(c.run({ repoId, op: { case: 'deleteUntracked', value: { paths: [] } } }), Code.InvalidArgument);
            await expectCode(c.run({ repoId, op: { case: 'stage', value: { paths: [' '] } } }), Code.InvalidArgument);
        });

        itUnlessGap(factory, 'git', 'gitPathOutsideRepo')('answers invalid_argument for a path outside the repo', async () => {
            const c = client();
            await expectCode(c.run({ repoId, op: { case: 'deleteUntracked', value: { paths: ['../outside.txt'] } } }), Code.InvalidArgument);
            await expectCode(c.run({ repoId, op: { case: 'discard', value: { paths: ['../outside.txt'] } } }), Code.InvalidArgument);
            await expectCode(c.run({ repoId, op: { case: 'stage', value: { paths: ['../outside.txt'] } } }), Code.InvalidArgument);
        });

        itUnlessGap(factory, 'git', 'gitNoOperation')('answers failed_precondition to continue or abort with no merge or rebase stopped', async () => {
            await expectCode(client().run({ repoId, op: { case: 'continueOperation', value: {} } }), Code.FailedPrecondition);
            await expectCode(client().run({ repoId, op: { case: 'abortOperation', value: {} } }), Code.FailedPrecondition);
        });

        onServer('refuses to switch branches while the tree is dirty', async () => {
            const status = await client().getStatus({ repoId });
            const other = (await client().listBranches({ repoId })).branches.find(b => !b.current);
            if (!other || !status.changes.some(c => c.stage !== ChangeStage.UNTRACKED)) {return;}
            await expectCode(client().run({ repoId, op: { case: 'branchSwitch', value: other.name } }), Code.FailedPrecondition);
            expect((await client().getStatus({ repoId })).branch).toBe(status.branch);
        });
    });

    describe('on the temp repo', () => {
        for (const stage of [ChangeStage.STAGED, ChangeStage.UNSTAGED]) {
            itGit(`pairs rename paths and preserves CRLF for stage ${stage}`, async () => {
                const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'coc-rename-rpc-')));
                let renamedRepo: AddedRepo | undefined;
                const scenarios: Array<{ oldPath: string; path: string; base: string; head: string; changes: number }> = JSON.parse(
                    fs.readFileSync(path.join(__dirname, '../../../coc-native/rust/core/tests/fixtures/git_reads/renames.json'), 'utf8'),
                );
                try {
                    git(root, 'init', '-q');
                    git(root, 'config', 'user.name', 'Conformance');
                    git(root, 'config', 'user.email', 'conformance@example.com');
                    git(root, 'config', 'commit.gpgsign', 'false');
                    git(root, 'config', 'core.autocrlf', 'false');
                    git(root, 'config', 'core.quotepath', 'false');
                    const prefix = (index: number) => `case ${index}\n`;
                    scenarios.forEach((s, index) => fs.writeFileSync(path.join(root, `${index}-${s.oldPath}`), prefix(index) + s.base));
                    git(root, 'add', '-A');
                    git(root, 'commit', '-qm', 'Initial');
                    scenarios.forEach((s, index) => {
                        const oldPath = `${index}-${s.oldPath}`, newPath = `${index}-${s.path}`;
                        if (stage === ChangeStage.STAGED) git(root, 'mv', '--', oldPath, newPath);
                        else fs.renameSync(path.join(root, oldPath), path.join(root, newPath));
                        fs.writeFileSync(path.join(root, newPath), prefix(index) + s.head);
                        if (stage === ChangeStage.STAGED) git(root, 'add', '--', newPath);
                        else git(root, 'add', '-N', '--', newPath);
                    });
                    renamedRepo = await t.addRepo!(root, uniqueLabel('renames'));
                    const status = await client().getStatus({ repoId: renamedRepo.id, refresh: true });
                    for (const [index, s] of scenarios.entries()) {
                        const change = status.changes.find(row => row.path === `${index}-${s.path}`)!;
                        expect(change).toMatchObject({ oldPath: `${index}-${s.oldPath}`, status: FileStatus.RENAMED, stage, additions: s.changes, deletions: s.changes });
                        const { diff } = await client().diff({
                            repoId: renamedRepo.id, path: change.path, oldPath: change.oldPath, source: { case: 'stage', value: stage },
                        });
                        expect(diff).toContain(`rename from ${change.oldPath}`);
                        expect(diff).toContain(`rename to ${change.path}`);
                        expect(diff).not.toContain('new file mode');
                        expect(diff.split('\n').filter(line => line.startsWith('+') && !line.startsWith('+++'))).toHaveLength(s.changes);
                        expect(diff.split('\n').filter(line => line.startsWith('-') && !line.startsWith('---'))).toHaveLength(s.changes);
                        if (s.changes) expect(diff).toContain(s.base.includes('\r') ? '-b\r\n+c\r' : '-b\n+c');
                        else expect(diff).not.toContain('@@');
                    }
                } finally {
                    await renamedRepo?.remove();
                    fs.rmSync(root, { recursive: true, force: true });
                }
            });
        }

        itGit('reads the branch, its upstream and each change with its stage', async () => {
            const status = await client().getStatus({ repoId });
            expect(status).toMatchObject({ branch: 'main', detachedSha: '', upstream: 'origin/main', ahead: 1, behind: 0, operation: '', untrackedTruncated: false });
            const rows = status.changes.map(c => [c.path, c.status, c.stage]).sort((a, b) => String(a[0]).localeCompare(String(b[0])));
            expect(rows).toEqual([
                ['src/a.txt', FileStatus.MODIFIED, ChangeStage.UNSTAGED],
                ['staged.txt', FileStatus.ADDED, ChangeStage.STAGED],
                ['untracked.txt', FileStatus.UNTRACKED, ChangeStage.UNTRACKED],
            ]);
            const a = status.changes.find(c => c.path === 'src/a.txt')!;
            expect([a.additions, a.deletions, a.binary, a.oldPath]).toEqual([2, 1, false, '']);
        });

        itGit('diffs unstaged, staged, untracked and committed changes', async () => {
            const c = client();
            const unstaged = await c.diff({ repoId, path: 'src/a.txt', source: { case: 'stage', value: ChangeStage.UNSTAGED } });
            expect(unstaged.truncated).toBe(false);
            expect(unstaged.diff).toContain('-two');
            expect(unstaged.diff).toContain('+TWO');
            expect(unstaged.diff).toContain('+four');

            const staged = await c.diff({ repoId, path: 'staged.txt', source: { case: 'stage', value: ChangeStage.STAGED } });
            expect(staged.diff).toContain('+staged');
            // staged.txt has no unstaged change, and src/a.txt nothing staged.
            expect((await c.diff({ repoId, path: 'staged.txt', source: { case: 'stage', value: ChangeStage.UNSTAGED } })).diff).toBe('');
            expect((await c.diff({ repoId, path: 'src/a.txt', source: { case: 'stage', value: ChangeStage.STAGED } })).diff).toBe('');

            const untracked = await c.diff({ repoId, path: 'untracked.txt', source: { case: 'stage', value: ChangeStage.UNTRACKED } });
            expect(untracked.diff).toBe('--- /dev/null\n+++ b/untracked.txt\n@@ -0,0 +1,2 @@\n+first\n+second\n');

            const committed = await c.diff({ repoId, path: 'README.md', source: { case: 'commitSha', value: temp!.shas.feature } });
            expect(committed.diff).toContain('+A feature.');
        });

        itGit('lists history newest first with bodies, parents and the unpushed count', async () => {
            const { commits, nextPageToken, unpushedCount } = await client().listCommits({ repoId });
            expect(nextPageToken).toBe('');
            expect(unpushedCount).toBe(1);
            expect(commits.map(c => [c.sha, c.subject])).toEqual([
                [temp!.shas.notes, 'Add notes'],
                [temp!.shas.feature, 'Add feature'],
                [temp!.shas.initial, 'Initial commit'],
            ]);
            expect(commits.map(c => c.parentShas)).toEqual([[temp!.shas.feature], [temp!.shas.initial], []]);
            expect(commits[1].body).toBe('Why the feature exists.');
            expect(commits[0].body).toBe('');
            expect(commits.every(c => c.author === 'Conformance')).toBe(true);
            const times = commits.map(c => timestampDate(c.committedAt!).getTime());
            expect(times.every(ms => ms <= Date.now() + 1000 && ms > Date.now() - 3_600_000)).toBe(true);
        });

        itGit('pages history two at a time and filters it by message', async () => {
            const first = await client().listCommits({ repoId, pageSize: 2 });
            expect(first.commits.map(c => c.subject)).toEqual(['Add notes', 'Add feature']);
            expect(first.nextPageToken).not.toBe('');
            const second = await client().listCommits({ repoId, pageSize: 2, pageToken: first.nextPageToken });
            expect(second.commits.map(c => c.subject)).toEqual(['Initial commit']);
            expect(second.nextPageToken).toBe('');
            const found = await client().listCommits({ repoId, query: 'feature' });
            expect(found.commits.map(c => c.sha)).toEqual([temp!.shas.feature]);
        });

        itGit('reads a commit with the files it changed', async () => {
            const first = await client().getCommit({ repoId, sha: temp!.shas.initial });
            expect(first.commit?.subject).toBe('Initial commit');
            expect(first.files.map(f => [f.path, f.status, f.stage, f.additions, f.deletions]).sort()).toEqual([
                ['README.md', FileStatus.ADDED, ChangeStage.UNSPECIFIED, 1, 0],
                ['src/a.txt', FileStatus.ADDED, ChangeStage.UNSPECIFIED, 3, 0],
            ].sort());
            const second = await client().getCommit({ repoId, sha: temp!.shas.feature.slice(0, 7) });
            expect(second.commit?.sha).toBe(temp!.shas.feature);
            expect(second.files.map(f => [f.path, f.status])).toEqual([['README.md', FileStatus.MODIFIED]]);
        });

        itGit('lists local and remote branches with their last commits', async () => {
            const local = (await client().listBranches({ repoId })).branches;
            expect(local.map(b => [b.name, b.current, b.remote]).sort()).toEqual([['feature', false, false], ['main', true, false]]);
            const main = local.find(b => b.name === 'main')!;
            expect(main.lastCommitSubject).toBe('Add notes');
            expect(local.find(b => b.name === 'feature')!.lastCommitSubject).toBe('Add feature');
            // Unset or a real time: the Node server reads git's relative dates ("5 minutes ago") and leaves it unset.
            for (const b of local) {
                if (b.lastCommitAt) {expect(Math.abs(timestampDate(b.lastCommitAt).getTime() - Date.now())).toBeLessThan(3_600_000);}
            }
            const remote = (await client().listBranches({ repoId, remote: true })).branches;
            expect(remote.map(b => [b.name, b.remote, b.current])).toEqual([['origin/main', true, false]]);
        });

        itGit('fetches from its remote without changing the tree', async () => {
            const before = await client().getStatus({ repoId });
            const answer = await client().run({ repoId, op: { case: 'fetch', value: {} } });
            expect(answer.success).toBe(true);
            expect(answer.jobId).toBe('');
            expect((await client().getStatus({ repoId })).changes).toEqual(before.changes);
        });

        itGit('stages and unstages a path', async () => {
            const staged = await client().run({ repoId, op: { case: 'stage', value: { paths: ['untracked.txt'] } } });
            expect(staged.success).toBe(true);
            let row = (await client().getStatus({ repoId })).changes.find(c => c.path === 'untracked.txt');
            expect([row?.status, row?.stage]).toEqual([FileStatus.ADDED, ChangeStage.STAGED]);
            expect(git(temp!.root, 'diff', '--cached', '--name-only').split('\n')).toContain('untracked.txt');

            const unstaged = await client().run({ repoId, op: { case: 'unstage', value: { paths: ['untracked.txt'] } } });
            expect(unstaged.success).toBe(true);
            row = (await client().getStatus({ repoId })).changes.find(c => c.path === 'untracked.txt');
            expect([row?.status, row?.stage]).toEqual([FileStatus.UNTRACKED, ChangeStage.UNTRACKED]);
        });

        itGit('creates, renames and deletes a branch without switching to it', async () => {
            const c = client();
            const name = uniqueLabel('conformance');
            expect((await c.run({ repoId, op: { case: 'branchCreate', value: { name, checkout: false } } })).success).toBe(true);
            expect((await c.listBranches({ repoId })).branches.find(b => b.name === name)?.current).toBe(false);

            const again = await c.run({ repoId, op: { case: 'branchCreate', value: { name } } });
            expect(again.success).toBe(false);
            expect(again.message).not.toBe('');

            const renamed = `${name}-renamed`;
            expect((await c.run({ repoId, op: { case: 'branchRename', value: { oldName: name, newName: renamed } } })).success).toBe(true);
            const names = (await c.listBranches({ repoId })).branches.map(b => b.name);
            expect(names).toContain(renamed);
            expect(names).not.toContain(name);

            expect((await c.run({ repoId, op: { case: 'branchDelete', value: { name: renamed } } })).success).toBe(true);
            expect((await c.listBranches({ repoId })).branches.map(b => b.name)).not.toContain(renamed);
            expect((await c.getStatus({ repoId })).branch).toBe('main');
        });

        itGit('answers success=false with git\'s message for a git failure', async () => {
            const answer = await client().run({ repoId, op: { case: 'branchDelete', value: { name: 'no-such-branch' } } });
            expect(answer.success).toBe(false);
            expect(answer.message).not.toBe('');
        });

        itGit('commits the staged changes only and reports the new commit', async () => {
            const answer = await client().run({ repoId, op: { case: 'commit', value: { message: 'Conformance commit\n\nWith a body.' } } });
            expect(answer).toMatchObject({ success: true, fileCount: 1, commitMode: 'staged' });
            expect(answer.sha).toMatch(SHA);
            expect(git(temp!.root, 'rev-parse', 'HEAD')).toBe(answer.sha);

            const { commits, unpushedCount } = await client().listCommits({ repoId, pageSize: 1 });
            expect(commits[0]).toMatchObject({ sha: answer.sha, subject: 'Conformance commit', body: 'With a body.', parentShas: [temp!.shas.notes] });
            expect(unpushedCount).toBe(2);
            const status = await client().getStatus({ repoId });
            expect(status.ahead).toBe(2);
            expect(status.changes.map(c => c.path).sort()).toEqual(['src/a.txt', 'untracked.txt']);
            expect((await client().getCommit({ repoId, sha: answer.sha })).files.map(f => [f.path, f.status])).toEqual([['staged.txt', FileStatus.ADDED]]);
        });

        itGit('amends the newest commit message', async () => {
            const answer = await client().run({ repoId, op: { case: 'amend', value: { title: 'Conformance commit, amended', body: 'New body.' } } });
            expect(answer.success).toBe(true);
            expect(answer.sha).toMatch(SHA);
            const [head] = (await client().listCommits({ repoId, pageSize: 1 })).commits;
            expect(head).toMatchObject({ sha: answer.sha, subject: 'Conformance commit, amended', body: 'New body.' });
        });

        itGit('discards an unstaged change and deletes an untracked file', async () => {
            expect((await client().run({ repoId, op: { case: 'discard', value: { paths: ['src/a.txt'] } } })).success).toBe(true);
            expect(fs.readFileSync(path.join(temp!.root, 'src/a.txt'), 'utf8')).toBe('one\ntwo\nthree\n');
            const deleted = await client().run({ repoId, op: { case: 'deleteUntracked', value: { paths: ['untracked.txt'] } } });
            expect(deleted, deleted.message).toMatchObject({ success: true, errors: [] });
            expect(fs.existsSync(path.join(temp!.root, 'untracked.txt'))).toBe(false);
            expect((await client().getStatus({ repoId })).changes).toEqual([]);
        });

        itGit('switches to a branch once the tree is clean, and back', async () => {
            expect((await client().run({ repoId, op: { case: 'branchSwitch', value: 'feature' } })).success).toBe(true);
            const status = await client().getStatus({ repoId });
            expect(status.branch).toBe('feature');
            expect((await client().listBranches({ repoId })).branches.find(b => b.current)?.name).toBe('feature');
            expect((await client().run({ repoId, op: { case: 'branchSwitch', value: 'main' } })).success).toBe(true);
            expect((await client().getStatus({ repoId })).branch).toBe('main');
        });
    });
});

describe.each(conformanceTargets())('GitService notes mirror ($name)', (factory) => {
    const onServer = itUnlessGap(factory, 'git');
    let t: ConformanceTarget;
    beforeAll(async () => { t = await factory.start(); });
    afterAll(async () => { await t?.close(); });

    onServer('answers My Work\'s notes mirror state', async () => {
        const { notesMirror: mirror } = await t.client(GitService).getStatus({ repoId: 'my_work', notesMirror: true });
        expect(mirror).toBeDefined();
        expect(typeof mirror?.enabled).toBe('boolean');
    });

    onServer('has no notes mirror for other repos and needs a repo id', async () => {
        const git = t.client(GitService);
        await expectCode(git.getStatus({ repoId: uniqueLabel('no-such-repo'), notesMirror: true }), Code.NotFound);
        await expectCode(git.run({ repoId: uniqueLabel('no-such-repo'), op: { case: 'syncNotesMirror', value: {} } }), Code.NotFound);
        await expectCode(git.getStatus({ repoId: '', notesMirror: true }), Code.InvalidArgument);
    });
});

/**
 * What needs more than Git, on a coc-server without a Node server (`COC_SERVER_WITHOUT_NODE`): commits
 * carried to another clone, a project's pull, and what an agent does (commit messages, reordering
 * commits, a better prompt for an automation). Runs with COC_CONFORMANCE_TARGET=rust-front.
 */
import { execFileSync } from 'child_process';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { rustFrontUnavailable, type RustFront } from './targets';
import { startWithoutNode } from './without-node';

const why = rustFrontUnavailable();
const REPO = 'ws-own-git', CLONE = 'ws-own-git-clone', ELSEWHERE = 'ws-own-git-elsewhere';
const SAID = 'fix: say b';

describe.skipIf(why !== undefined)(`Git runs without Node${why ? ` [skipped: ${why}]` : ''}`, () => {
    let dir: string;
    let front: RustFront;
    const at = (name: string) => path.join(dir, name);
    const git = (name: string, ...args: string[]) => execFileSync('git', args, { cwd: at(name), encoding: 'utf8' }).trim();
    const write = (name: string, text: string) => fs.writeFileSync(path.join(at(name), 'a.txt'), text);
    const commit = (name: string, text: string) => {
        write(name, `${text}\n`);
        git(name, 'add', '.');
        git(name, 'commit', '-qm', text);
        return git(name, 'rev-parse', 'HEAD');
    };

    async function call(method: string, request: object): Promise<any> {
        const answer = await fetch(`${front.url}/rpc/coc.v1.${method}`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(request) });
        return answer.json();
    }
    const run = (repoId: string, what: object) => call('GitService/Run', { repoId, ...what });
    /** What Copilot was sent, as text. */
    const sent = () => fs.readFileSync(at('cli.log'), 'utf8').split('\n').filter(line => line.includes('"session.send"'));

    beforeAll(async () => {
        dir = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), 'coc-conformance-own-git-')));
        fs.mkdirSync(at('repo'));
        git('repo', 'init', '-q', '-b', 'main');
        const named = (name: string) => {
            for (const [key, value] of [['user.name', 'Nobody'], ['user.email', 'nobody@example.com'], ['core.autocrlf', 'false']]) {git(name, 'config', key, value);}
        };
        named('repo');
        commit('repo', 'a');
        git('repo', 'clone', '-q', '--bare', '.', at('origin.git'));
        git('repo', 'remote', 'add', 'origin', at('origin.git'));
        git('repo', 'fetch', '-q');
        git('repo', 'branch', '-q', '-u', 'origin/main');
        for (const name of ['clone', 'elsewhere']) {
            git('repo', 'clone', '-q', at('origin.git'), at(name));
            named(name);
        }
        git('elsewhere', 'remote', 'set-url', 'origin', 'https://github.com/acme/elsewhere.git');
        front = await startWithoutNode(dir, REPO, {}, 'copilot:\n  transformTransport: sdk\n', { FAKE_COPILOT_SAYS: SAID });
        for (const [id, name] of [[REPO, 'repo'], [CLONE, 'clone'], [ELSEWHERE, 'elsewhere']]) {await call('ProjectService/CreateRepo', { id, rootPath: at(name), name });}
    }, 120_000);

    afterAll(async () => {
        await front?.close();
        fs.rmSync(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 200 });
    });

    it('carries commits to another clone, and only to a clone of the same repository', async () => {
        const shas = [commit('repo', 'b'), commit('repo', 'c')];
        const { diff, patchSource } = await call('GitService/Diff', { repoId: REPO, formatPatch: { shas } });
        expect(patchSource).toMatchObject({ repoId: REPO, repoName: 'repo', commits: [{ sha: shas[0], subject: 'b', author: expect.any(String) }, { sha: shas[1], subject: 'c' }] });
        const applyPatch = { patch: diff, source: patchSource };

        expect(await run(ELSEWHERE, { applyPatch })).toMatchObject({ code: 'repo-mismatch' });
        write('clone', 'mine\n');
        expect(await run(CLONE, { applyPatch })).toMatchObject({ dirty: true });
        expect(git('clone', 'log', '--format=%s')).toBe('a');
        git('clone', 'checkout', '-q', '.');

        const applied = await run(CLONE, { applyPatch });
        expect(applied, JSON.stringify(applied)).toMatchObject({ success: true, appliedCount: 2, targetBranch: 'main', sha: git('clone', 'rev-parse', 'HEAD') });
        expect(git('clone', 'log', '--format=%s')).toBe('c\nb\na');
        const { operation } = await call('GitService/GetOperation', { repoId: CLONE, id: applied.jobId });
        expect(operation).toMatchObject({ kind: 'cherry-pick-transfer', status: 'success', metadata: { sourceWorkspace: { id: REPO }, targetWorkspace: { id: CLONE } } });

        expect(await call('GitService/Diff', { repoId: REPO, formatPatch: { shas: ['0'.repeat(40)] } })).toMatchObject({ code: 'not_found' });
        expect(await run(CLONE, { applyPatch: { source: patchSource } })).toMatchObject({ code: 'invalid_argument' });
    }, 60_000);

    it('pulls every repo of a project', async () => {
        git('repo', 'push', '-q', 'origin', 'main');
        git('clone', 'reset', '-q', '--hard', 'origin/main');
        write('elsewhere', 'mine\n');
        const { project } = await call('ProjectService/CreateProject', { name: 'All', repoIds: [REPO, CLONE, ELSEWHERE] });
        const { memberPulls } = await run(project.id, { pullAll: {} });
        expect(memberPulls).toMatchObject([
            { repoId: REPO, name: 'repo', outcome: 'success', updated: false },
            { repoId: CLONE, outcome: 'success', updated: true },
            { repoId: ELSEWHERE, outcome: 'skipped-dirty' },
        ]);
        expect(git('clone', 'rev-parse', 'HEAD')).toBe(git('repo', 'rev-parse', 'HEAD'));
        expect(await run('none', { pullAll: {} })).toMatchObject({ code: 'not_found' });
    }, 60_000);

    it('asks an agent for a commit message', async () => {
        expect(await run(REPO, { generateMessage: {} })).toMatchObject({ message: 'Nothing to commit' });
        write('repo', 'changed\n');
        const written = await run(REPO, { generateMessage: {} });
        expect(written, JSON.stringify(written)).toMatchObject({ success: true, generatedMessage: SAID, commitMode: 'all', fileCount: 1 });
        expect(sent().at(-1)).toContain('a.txt');
        git('repo', 'checkout', '-q', '.');
    }, 60_000);

    it('has a chat reorder commits, and ends the job with it', async () => {
        const shas = git('repo', 'log', '--format=%H', '-2').split('\n');
        const started = await run(REPO, { rebaseReorder: { shas } });
        expect(started, JSON.stringify(started)).toMatchObject({ success: true, jobId: expect.any(String), taskId: expect.any(String) });
        await vi.waitFor(async () => expect((await call('GitService/GetOperation', { repoId: REPO, id: started.jobId })).operation).toMatchObject({ kind: 'rebase-reorder', status: 'success' }), { timeout: 30_000, interval: 100 });
        expect(sent().at(-1)).toContain(shas[0]);
        expect(await run(REPO, { rebaseReorder: {} })).toMatchObject({ code: 'invalid_argument' });
    }, 60_000);

    it('asks an agent for a better prompt for an automation', async () => {
        const automation = { name: 'Daily', action: { prompt: 'look at the build' } };
        const refined = await call('AutomationService/CreateAutomation', { repoId: REPO, refinePrompt: true, validateOnly: true, refineHint: 'be brief', automation });
        expect(refined, JSON.stringify(refined)).toMatchObject({ automation: { name: 'Daily', action: { prompt: SAID } }, rawPrompt: SAID });
        expect(sent().at(-1)).toMatch(/look at the build.*be brief|be brief.*look at the build/);
    }, 60_000);
});

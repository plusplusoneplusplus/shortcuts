/** The git rules answer through the addon what the TypeScript they replaced did; safe pulls run on real clones. */
import { execFileSync } from 'node:child_process';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import {
    autoPullStatus, BranchService, buildCommitMessagePrompt, checkCommitHash, checkSafePull, cleanCommitMessage, cloneDirectoryName,
    gitStatusFromChar,     parseGitHubOrigin, patchBranchRefusal, patchFailure, patchRefusal, patchRepoStateRefusal, planAutoPull, readGitHashes, RuleError, runSafePull,
} from '../src';

// eslint-disable-next-line @typescript-eslint/no-explicit-any
type Op = Record<string, any> & { op: string };
const golden = JSON.parse(fs.readFileSync(path.join(__dirname, '../rust/core/tests/fixtures/git_rules/golden.json'), 'utf8')) as {
    cases: Array<{ op: Op; value: unknown }>;
};

const rules: Record<string, (op: Op) => unknown> = {
    hashList: op => ({ hashes: readGitHashes(op.value, op.field) }),
    commitHash: op => checkCommitHash(op.value, op.field),
    cloneName: op => cloneDirectoryName(op.url),
    githubRemote: op => parseGitHubOrigin(op.url),
    commitPrompt: op => buildCommitMessagePrompt(op.repoRoot, op.context),
    cleanMessage: op => cleanCommitMessage(op.raw),
    patchRefusal: op => patchRefusal(op.body, { identity: op.target, name: op.name }),
    patchRepoState: op => patchRepoStateRefusal(op.repoState),
    patchBranch: op => patchBranchRefusal(op.branch),
    patchFailure: op => patchFailure(op.result as never),
    autoPullArm: op => planAutoPull(op as never),
    autoPullStatus: op => autoPullStatus(op.preference, op.state, op.nextRunAt),
};

function answer(op: Op): unknown {
    try {
        return rules[op.op](op) ?? null;
    } catch (error) {
        if (!(error instanceof RuleError)) {throw error;}
        const { status, message, code, fields } = error;
        return { error: { status, message, code: code ?? null, ...(fields ? { fields } : {}) } };
    }
}

describe('git rules', () => {
    it.each(Object.keys(rules))('%s matches every recorded case', name => {
        const cases = golden.cases.filter(({ op }) => op.op === name && (op.windows ?? process.platform === 'win32') === (process.platform === 'win32'));
        expect(cases.length).toBeGreaterThan(2);
        for (const { op, value } of cases) {
            expect(answer(op), JSON.stringify(op).slice(0, 300)).toEqual(value);
        }
    });

    it('names the status behind a letter', () => {
        expect(['M', '?', 'X'].map(gitStatusFromChar)).toEqual(['modified', 'untracked', 'X']);
    });

    it('checks a patch request before its target is known', () => {
        const patch = { format: 'format-patch', body: 'From x' };
        expect(patchRefusal({ patch, sourceRepoName: 'repo' })).toBeNull();
        expect(patchRefusal({ patch })).toMatchObject({ status: 400, payload: { code: 'repo-mismatch' } });
        expect(() => patchRefusal({ sourceRepoName: 'repo' })).toThrow('Missing or invalid format-patch payload');
    });
});

describe('safe pull', () => {
    let root: string;
    let remote: string;
    let work: string;
    let other: string;
    const git = (cwd: string, ...args: string[]) => execFileSync('git', args, { cwd, encoding: 'utf8', stdio: 'pipe' }).trim();
    const commit = (cwd: string, text: string) => {
        fs.writeFileSync(path.join(cwd, 'a.txt'), text);
        git(cwd, 'add', '.');
        git(cwd, 'commit', '-m', text.trim());
    };
    const clone = (name: string) => {
        // Before the checkout: CRLF files would count as edits once the setting is off.
        git(root, 'clone', '-q', '-c', 'core.autocrlf=false', remote, name);
        const dir = path.join(root, name);
        for (const [key, value] of [['user.name', 'T'], ['user.email', 't@example.com'], ['commit.gpgsign', 'false']]) {git(dir, 'config', key, value);}
        return dir;
    };

    beforeEach(() => {
        root = fs.mkdtempSync(path.join(os.tmpdir(), 'safe-pull-'));
        remote = path.join(root, 'remote.git');
        git(root, 'init', '-q', '--bare', '-b', 'main', remote);
        other = clone('other');
        git(other, 'checkout', '-q', '-B', 'main');
        commit(other, 'one\n');
        git(other, 'push', '-q', '-u', 'origin', 'main');
        work = clone('work');
    });

    afterEach(() => fs.rmSync(root, { recursive: true, force: true, maxRetries: 5 }));

    it('pulls a clean tree and says whether HEAD moved', async () => {
        fs.writeFileSync(path.join(work, 'untracked.txt'), 'x');
        expect(await checkSafePull(work)).toBeUndefined();
        expect(await runSafePull(work)).toMatchObject({ result: { outcome: 'success', updated: false }, job: { success: true } });
        commit(other, 'two\n');
        git(other, 'push', '-q');
        expect(await runSafePull(work)).toMatchObject({ result: { outcome: 'success', updated: true } });
        expect(git(work, 'rev-parse', 'HEAD')).toBe(git(other, 'rev-parse', 'HEAD'));
    });

    it('refuses a tree with local changes', async () => {
        fs.writeFileSync(path.join(work, 'a.txt'), 'edited\n');
        expect(await checkSafePull(work)).toMatchObject({ outcome: 'skipped-dirty' });
    });

    it('rolls a conflicting pull back', async () => {
        commit(other, 'theirs\n');
        git(other, 'push', '-q');
        commit(work, 'mine\n');
        const head = git(work, 'rev-parse', 'HEAD');
        const { result, job } = await runSafePull(work);
        expect(result.outcome).toBe('failed-conflict');
        expect(result.message).toContain('rolled back');
        expect(job).toEqual({ success: false, error: result.message });
        expect((await new BranchService().getRepoState(work)).operation).toBe('none');
        expect(git(work, 'rev-parse', 'HEAD')).toBe(head);
        expect(git(work, 'status', '--porcelain')).toBe('');
    });
});

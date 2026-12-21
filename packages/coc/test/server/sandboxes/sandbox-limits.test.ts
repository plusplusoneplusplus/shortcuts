/**
 * Repo sandbox limits: per-repo maximum (default and overrides) and the
 * free-space check, against real Git with local bare repos behind test URLs.
 */

import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { execFileSync } from 'child_process';
import { parseSandboxRepoLimits as parseRepoLimits } from '@plusplusoneplusplus/coc-native';
import { SandboxService, SandboxError, type SandboxGitRunner } from '../../../src/server/sandboxes/sandbox-service';
import { createMockProcessStore } from '../helpers/mock-process-store';

function git(cwd: string, ...args: string[]): void {
    execFileSync('git', ['-C', cwd, ...args], { encoding: 'utf-8' });
}

function makeRemote(root: string, name: string, bytes: number): string {
    const work = path.join(root, `${name}-work`);
    fs.mkdirSync(work, { recursive: true });
    git(work, 'init', '-q', '-b', 'main');
    git(work, 'config', 'user.email', 'test@test.com');
    git(work, 'config', 'user.name', 'Test');
    git(work, 'config', 'commit.gpgsign', 'false');
    fs.writeFileSync(path.join(work, 'data.bin'), Buffer.alloc(bytes, 1));
    fs.mkdirSync(path.join(work, 'sub'));
    fs.writeFileSync(path.join(work, 'sub', 'a.txt'), 'hello');
    git(work, 'add', '-A');
    git(work, 'commit', '-q', '-m', 'init');
    const bare = path.join(root, `${name}.git`);
    execFileSync('git', ['clone', '-q', '--bare', work, bare]);
    return bare;
}

describe('parseRepoLimits', () => {
    it('reads host/owner/repo and URL forms, ignoring comments and junk', () => {
        const limits = parseRepoLimits([
            'github.com/Acme/Monorepo = 2',
            'https://dev.azure.com/org/proj/_git/big.git=1  # huge',
            'git@github.com:acme/tools.git = 3',
            '',
            '# a comment',
            'not a line',
            'github.com/acme/bad = x',
        ].join('\n'));
        expect([...limits.entries()]).toEqual([
            ['github.com/acme/monorepo', 2],
            ['dev.azure.com/org/proj/_git/big', 1],
            ['github.com/acme/tools', 3],
        ]);
    });
});

describe('sandbox limits', () => {
    let tmp: string;
    let remotes: Record<string, string>;
    let maxPerRepo: number;
    let repoLimits: string;
    let free: number | undefined;
    let minFree: number;
    let service: SandboxService;
    let beforeWorktree: () => Promise<void>;
    let freeChecks: number;

    const URL_SMALL = 'https://git.example.test/acme/small.git';
    const URL_BIG = 'https://git.example.test/acme/big.git';
    const URL_BIG2 = 'https://git.example.test/acme/big2.git';

    beforeEach(() => {
        tmp = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'sandbox-limits-')));
        remotes = { [URL_SMALL]: makeRemote(tmp, 'small', 1000), [URL_BIG]: makeRemote(tmp, 'big', 50_000), [URL_BIG2]: makeRemote(tmp, 'big2', 50_000) };
        beforeWorktree = async () => {};
        freeChecks = 0;
        maxPerRepo = 2;
        repoLimits = '';
        free = undefined;
        minFree = 0;
        const runner: SandboxGitRunner = async (args, cwd) => {
            if (args[0] === 'worktree' && args[1] === 'add') await beforeWorktree();
            return execFileSync('git', ['-C', cwd, ...args.map(a => remotes[a] ?? a)], { encoding: 'utf-8' });
        };
        service = new SandboxService({
            dataDir: path.join(tmp, 'data'), store: createMockProcessStore(), isEnabled: () => true, maxSandboxes: () => 10,
            maxPerRepo: () => maxPerRepo, repoLimits: () => repoLimits, minFreeBytes: () => minFree,
            freeBytes: async () => { freeChecks++; return free; }, git: runner,
        });
    });

    afterEach(() => fs.rmSync(tmp, { recursive: true, force: true }));

    async function make(url: string) {
        const sandbox = await service.create({ repos: [{ url }] });
        await service.waitForPrepared(sandbox.id);
        return (await service.get(sandbox.id))!;
    }

    async function refusal(url: string): Promise<SandboxError> {
        try {
            await service.create({ repos: [{ url }] });
        } catch (error) {
            return error as SandboxError;
        }
        throw new Error('expected a refusal');
    }

    it('caps sandboxes per repo URL at the default, counting only live ones', async () => {
        const a = await make(URL_SMALL);
        await make(URL_SMALL);
        const err = await refusal(URL_SMALL);
        expect(err.status).toBe(429);
        expect(err.message).toContain('git.example.test/acme/small already has 2 sandboxes');
        expect((await make(URL_BIG)).status).toBe('ready');
        await service.remove(a.id, { force: true });
        expect((await make(URL_SMALL)).status).toBe('ready');
    });

    it('applies a per-repo override above or below the default', async () => {
        repoLimits = 'git.example.test/acme/big = 1\ngit.example.test/acme/small = 3';
        await make(URL_BIG);
        expect((await refusal(URL_BIG)).message).toContain('already has 1 sandboxes');
        await make(URL_SMALL);
        await make(URL_SMALL);
        expect((await make(URL_SMALL)).status).toBe('ready');
    });

    it('records the checkout size measured from Git', async () => {
        const sandbox = await make(URL_BIG);
        expect(sandbox.sizeBytes).toBe(50_005);
    });

    it('fails a sandbox whose checkout would leave less than the reserve free', async () => {
        free = 100_000;
        minFree = 60_000;
        expect((await make(URL_SMALL)).status).toBe('ready');
        const big = await make(URL_BIG);
        expect(big.status).toBe('failed');
        expect(big.error).toMatch(/^Not enough disk space: the checkouts need .* must stay free \(Admin > Sandboxes\)$/);
        expect(fs.existsSync(path.join(big.rootPath, 'big'))).toBe(false);
    });

    it('counts space held by sandboxes being prepared at the same time', async () => {
        free = 60_000;
        // Hold worktree creation until both sandboxes have checked free space,
        // so the first one's reservation is still held when the second checks.
        beforeWorktree = () => new Promise<void>(resolve => {
            const poll = () => (freeChecks >= 2 ? resolve() : setTimeout(poll, 5));
            poll();
        });
        const first = await service.create({ repos: [{ url: URL_BIG }] });
        const second = await service.create({ repos: [{ url: URL_BIG2 }] });
        await Promise.all([service.waitForPrepared(first.id), service.waitForPrepared(second.id)]);
        const statuses = [(await service.get(first.id))!.status, (await service.get(second.id))!.status].sort();
        expect(statuses).toEqual(['failed', 'ready']);
    });

    it('skips the space check when free space is unknown, and reports it in capabilities', async () => {
        free = undefined;
        expect((await make(URL_BIG)).status).toBe('ready');
        free = 123;
        minFree = 7;
        expect(await service.capabilities()).toMatchObject({ freeBytes: 123, minFreeBytes: 7, maxPerRepo: 2 });
    });
});

import { describe, it, expect, vi } from 'vitest';
import { execFileSync } from 'child_process';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { writeSandboxPrText } from '../../../src/server/sandboxes/sandbox-pr-text';

function git(cwd: string, ...args: string[]): string {
    return execFileSync('git', ['-C', cwd, ...args], { encoding: 'utf-8' });
}

function makeRepo() {
    const dir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'pr-text-')));
    git(dir, 'init', '-q', '-b', 'main');
    git(dir, 'config', 'user.email', 't@t');
    git(dir, 'config', 'user.name', 'T');
    git(dir, 'config', 'commit.gpgsign', 'false');
    fs.writeFileSync(path.join(dir, 'a.txt'), 'one\n');
    git(dir, 'add', '-A');
    git(dir, 'commit', '-q', '-m', 'init');
    const baseSha = git(dir, 'rev-parse', 'HEAD').trim();
    fs.writeFileSync(path.join(dir, 'a.txt'), 'two\n');
    git(dir, 'commit', '-qam', 'Speed up login checks', '-m', 'Cache the token lookup.');
    fs.writeFileSync(path.join(dir, 'b.txt'), 'new\n');
    git(dir, 'add', '-A');
    git(dir, 'commit', '-q', '-m', 'Add login timing test');
    return { repo: { name: 'app', url: 'u', path: dir, readOnly: false, baseSha }, dir };
}

const run = (args: string[], cwd: string) => Promise.resolve(git(cwd, ...args));

describe('sandbox PR text', () => {
    // The prompt, its limits and how the answer is read: coc-native's sandboxes goldens.
    it('sends the commits, files, diff and request of the branch', async () => {
        const { repo, dir } = makeRepo();
        try {
            const invoke = vi.fn(async (_prompt: string) => ({ success: true as const, response: 'Title' }));
            await writeSandboxPrText(run, repo as never, { sandboxTitle: 'Thread', request: '  Make login faster  ', invoke });
            const prompt = invoke.mock.calls[0][0];
            expect(prompt).toContain('- Add login timing test\n- Speed up login checks\n  Cache the token lookup.\n');
            expect(prompt).toContain('- M a.txt\n- A b.txt');
            expect(prompt).toContain('+two');
            expect(prompt).toContain('<request>\nMake login faster\n</request>');
        } finally {
            fs.rmSync(dir, { recursive: true, force: true });
        }
    });

    it('asks AI and falls back when it fails', async () => {
        const { repo, dir } = makeRepo();
        try {
            const ok = vi.fn(async () => ({ success: true as const, response: 'Speed up login\n\nCaches tokens.' }));
            expect(await writeSandboxPrText(run, repo as never, { sandboxTitle: 'Thread', request: 'r', invoke: ok })).toEqual({ title: 'Speed up login', body: 'Caches tokens.' });
            expect(ok.mock.calls[0][0]).toContain('Add login timing test');
            const failed = vi.fn(async () => ({ success: false as const, error: 'down', unavailable: true }));
            expect(await writeSandboxPrText(run, repo as never, { sandboxTitle: 'Thread', invoke: failed })).toEqual({ title: 'Add login timing test' });
            const thrown = vi.fn(async () => { throw new Error('boom'); });
            expect(await writeSandboxPrText(run, repo as never, { sandboxTitle: 'Thread', invoke: thrown })).toEqual({ title: 'Add login timing test' });
            const badGit = () => Promise.reject(new Error('no git'));
            expect(await writeSandboxPrText(badGit, repo as never, { sandboxTitle: 'Thread', invoke: ok })).toEqual({ title: 'Thread' });
        } finally {
            fs.rmSync(dir, { recursive: true, force: true });
        }
    });
});

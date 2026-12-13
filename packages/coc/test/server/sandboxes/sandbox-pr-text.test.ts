import { describe, it, expect, vi } from 'vitest';
import { execFileSync } from 'child_process';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import {
    PR_TEXT_DIFF_MAX_CHARS,
    buildSandboxPrTextPrompt,
    fallbackSandboxPrTitle,
    parseSandboxPrText,
    readSandboxPrContext,
    writeSandboxPrText,
} from '../../../src/server/sandboxes/sandbox-pr-text';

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
    it('reads the commits, files and diff of the branch', async () => {
        const { repo, dir } = makeRepo();
        try {
            const context = await readSandboxPrContext(run, repo as never, '  Make login faster  ');
            expect(context.commits).toEqual([
                { subject: 'Add login timing test', body: '' },
                { subject: 'Speed up login checks', body: 'Cache the token lookup.' },
            ]);
            expect(context.files).toEqual(['M\ta.txt', 'A\tb.txt']);
            expect(context.diff).toContain('+two');
            expect(context.request).toBe('Make login faster');
        } finally {
            fs.rmSync(dir, { recursive: true, force: true });
        }
    });

    it('builds a prompt with the request, commits, files and a capped diff', () => {
        const prompt = buildSandboxPrTextPrompt({
            repoName: 'app', commits: [{ subject: 'Fix it', body: '' }], files: ['M\ta.txt'], diff: 'x'.repeat(PR_TEXT_DIFF_MAX_CHARS + 10), request: 'Make login faster',
        });
        expect(prompt).toContain('"app"');
        expect(prompt).toContain('<request>\nMake login faster\n</request>');
        expect(prompt).toContain('- Fix it');
        expect(prompt).toContain('- M a.txt');
        expect(prompt).toContain('[diff truncated');
    });

    it('parses the title line and description, cleaning prefixes, quotes and fences', () => {
        expect(parseSandboxPrText('Title: "Speed up login."\n\nCaches the token.\n\n- One')).toEqual({ title: 'Speed up login', body: 'Caches the token.\n\n- One' });
        expect(parseSandboxPrText('```\n# Speed up login\n\nBody\n```')).toEqual({ title: 'Speed up login', body: 'Body' });
        expect(parseSandboxPrText('Only a title')).toEqual({ title: 'Only a title' });
        expect(parseSandboxPrText('   ')).toBeNull();
        expect(parseSandboxPrText('x'.repeat(150))!.title.length).toBe(100);
    });

    it('falls back to the newest commit subject, then the sandbox title', () => {
        expect(fallbackSandboxPrTitle({ commits: [{ subject: 'Newest', body: '' }, { subject: 'Old', body: '' }] }, 'Thread')).toBe('Newest');
        expect(fallbackSandboxPrTitle({ commits: [] }, 'Thread')).toBe('Thread');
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

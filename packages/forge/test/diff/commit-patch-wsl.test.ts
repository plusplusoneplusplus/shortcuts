import { describe, expect, it, vi } from 'vitest';
import { loadComparisonPatch, loadCommitShowPatch, loadCommitFiles } from '../../src/diff/local-patch';
import { createCommitDiffProvider, createWorkingTreeDiffProvider } from '../../src/diff/git-diff-provider';
import { GitLogService } from '../../src/git/git-log-service';
import { WorkingTreeService } from '../../src/git/working-tree-service';
import { execFileAsync } from '@plusplusoneplusplus/coc-core/platform';
import { loadNativeGit, NativeAddonLoadError } from '@plusplusoneplusplus/coc-native';

vi.mock('@plusplusoneplusplus/coc-native', async (importOriginal) => {
    const actual = await importOriginal<typeof import('@plusplusoneplusplus/coc-native')>();
    const { withWslGitTransport } = await import('../helpers/wsl-git-transport');
    const mocked = {
        ...actual,
        ensureGitSafeDirectoryAsync: vi.fn(),
        getWslExecutablePath: () => 'C:\\Windows\\System32\\wsl.exe'
    };
    return { ...mocked, execGitAsync: withWslGitTransport(mocked) };
});

vi.mock('@plusplusoneplusplus/coc-core/platform', async (importOriginal) => {
    const actual = await importOriginal<typeof import('@plusplusoneplusplus/coc-core/platform')>();
    return {
        ...actual,
        execFileAsync: vi.fn()
    };
});
const raw = 'diff --git "a/caf\\303\\251.txt" "b/caf\\303\\251.txt"\n@@ -1 +1 @@\n-old\n+new\n';

async function loadWithReversedPlanning<T>(roots: string[], load: (root: string) => Promise<T>): Promise<T[]> {
    const addon = loadNativeGit();
    const prepare = addon.prepareGitRevisionPatch.bind(addon);
    let release!: () => void;
    const gate = new Promise<void>(resolve => { release = resolve; });
    const planning = vi.spyOn(addon, 'prepareGitRevisionPatch').mockImplementationOnce(async (...args) => {
        const plan = await prepare(...args);
        await gate;
        return plan;
    });
    const results = Promise.all(roots.map(load));
    try {
        // The second request must reach transport before the first plan is released.
        await vi.waitFor(() => expect(execFileAsync).toHaveBeenCalledTimes(1));
        release();
        return await results;
    } finally {
        release();
        planning.mockRestore();
    }
}

describe('commit WSL transport using Rust planning and processing', () => {
    it.each([false, true])('GitLogService commit patches use each WSL root and preserve first-parent bytes (reversed planning: %s)', async reversedPlanning => {
        vi.mocked(execFileAsync).mockClear();
        vi.mocked(execFileAsync).mockImplementation(async (_exec, args) => ({
            stdout: raw.replace('+new', args?.includes('Debian') ? '+two' : '+one'), stderr: '',
        }));
        const roots = ['\\\\wsl$\\Ubuntu\\home\\one\\repo', '\\\\wsl$\\Debian\\home\\two\\repo'];
        const service = new GitLogService();
        const load = (root: string) => service.getCommitDiff(root, 'HEAD');
        const results = reversedPlanning ? await loadWithReversedPlanning(roots, load) : await Promise.all(roots.map(load));
        for (const [index, marker] of ['one', 'two'].entries()) {
            expect(results[index]).toBe(raw.replace('+new', `+${marker}`).slice(0, -1));
            const calls = vi.mocked(execFileAsync).mock.calls.filter(call => call[1]?.includes(index ? 'Debian' : 'Ubuntu'));
            expect(calls).toHaveLength(1);
            const call = calls[0];
            expect(call[1]).toEqual(expect.arrayContaining([
                index ? 'Debian' : 'Ubuntu', `/home/${marker}/repo`,
                '--literal-pathspecs', 'diff-tree', '--root', '--diff-merges=first-parent', 'HEAD',
            ]));
            expect(call[1]).not.toContain('show');
        }
        vi.mocked(execFileAsync).mockRejectedValue({ stderr: 'commit transport failed' });
        expect(await service.getCommitDiff(roots[0], 'HEAD')).toBe('');
    });

    it('routes concurrent roots/distro and uses one native plan for all five operations', async () => {
        vi.mocked(execFileAsync).mockImplementation(async (_exec, args) => ({
            stdout: raw.replace('+new', args?.includes('Debian') ? '+two' : '+one'), stderr: '',
        }));
        const roots = ['\\\\wsl$\\Ubuntu\\home\\one\\repo', '\\\\wsl$\\Debian\\home\\two\\repo'];
        const providers = roots.map(root => createCommitDiffProvider(root, 'HEAD'));
        const lists = await Promise.all(providers.map(provider => provider.listFiles()));
        lists.forEach(files => expect(files[0]).toMatchObject({ path: 'café.txt', additions: 1, deletions: 1 }));
        for (const [index, distro] of ['Ubuntu', 'Debian'].entries()) {
            const call = vi.mocked(execFileAsync).mock.calls.find(call => call[1]?.includes(distro))!;
            expect(call[1]).toContain(`/home/${index === 0 ? 'one' : 'two'}/repo`);
            expect(call[1]).toContain('diff-tree');
            expect(call[1]).toContain('--diff-merges=first-parent');
            expect(call[1]).toContain('--root');
            expect(call[1]).toContain('--literal-pathspecs');
        }
        const oneRaw = raw.replace('+new', '+one').slice(0, -1);
        const expected = await loadNativeGit().processGitPatch(oneRaw, 2);
        expect(await providers[0].getFileDiff('café.txt', { contextLines: 0, maxLines: 2 })).toEqual(expected.content);
        expect(vi.mocked(execFileAsync).mock.calls.at(-1)?.[1]).toContain('-U0');
        expect((await providers[0].getFullDiff()).raw).toBe(oneRaw);
        expect((await providers[0].prefetchAll()).get('café.txt')?.raw).toBe(oneRaw);
        expect(await providers[0].getSummary()).toEqual({ filesChanged: 1, additions: 1, deletions: 1 });
        expect((await providers[1].getFullDiff()).raw).toContain('+two');
    });

    it('uses git-show (first-parent for merges) for routes with native truncation', async () => {
        vi.mocked(execFileAsync).mockResolvedValue({ stdout: raw, stderr: '' });
        const result = await loadCommitShowPatch('\\\\wsl$\\Ubuntu\\home\\repo', 'HEAD', 'café.txt', { contextLines: 99999, maxLines: 2 });
        expect(result.content).toEqual((await loadNativeGit().processGitPatch(raw.slice(0, -1), 2)).content);
        const args = vi.mocked(execFileAsync).mock.calls.at(-1)?.[1];
        expect(args).toContain('show');
        expect(args).toContain('--format=');
        expect(args).toContain('-U99999');
        expect(args).toContain('--diff-merges=first-parent');
        expect(args).not.toContain('diff-tree');
    });

    it('routes metadata batches by distro and joins literal paths in Rust', async () => {
        vi.mocked(execFileAsync).mockImplementation(async (_exec, args) => ({
            stdout: args?.includes('--format=%P') ? '' : args?.includes('--name-status')
                ? 'R100\0old\0café\t\n.txt\0M\0bin\0'
                : `${args?.includes('Debian') ? 2 : 1}\t0\t\0old\0café\t\n.txt\0-\t-\tbin\0`,
            stderr: '',
        }));
        const roots = ['\\\\wsl$\\Ubuntu\\home\\one\\repo', '\\\\wsl$\\Debian\\home\\two\\repo'];
        const results = await Promise.all(roots.map(root => loadCommitFiles(root, 'HEAD')));
        results.forEach((files, index) => expect(files).toEqual([
            { path: 'café\t\n.txt', originalPath: 'old', status: 'renamed', additions: index + 1, deletions: 0 },
            { path: 'bin', status: 'modified' },
        ]));
        for (const distro of ['Ubuntu', 'Debian']) {
            const calls = vi.mocked(execFileAsync).mock.calls.filter(call => call[1]?.includes(distro) && call[1]?.includes('-z'));
            expect(calls).toHaveLength(2);
            calls.forEach(call => expect(call[1]).toEqual(expect.arrayContaining(['--root', '--diff-merges=first-parent', '--literal-pathspecs'])));
        }
    });

    it('GitLogService attaches each WSL comparison parent and preserves literal metadata', async () => {
        vi.mocked(execFileAsync).mockClear();
        vi.mocked(execFileAsync).mockImplementation(async (_exec, args) => ({
            stdout: args?.includes('--format=%P') ? (args.includes('Debian') ? '' : 'parent-one parent-two\n')
                : args?.includes('--name-status') ? 'R100\0old\0café\t\n.txt\0M\0bin\0'
                : '2\t1\t\0old\0café\t\n.txt\0-\t-\tbin\0',
            stderr: '',
        }));
        const roots = ['\\\\wsl$\\Ubuntu\\home\\one\\repo', '\\\\wsl$\\Debian\\home\\two\\repo'];
        await expect(loadNativeGit().gitCommitFiles(roots[0], 'HEAD')).rejects.toThrow();
        const service = new GitLogService();
        const results = await Promise.all(roots.map(root => service.getCommitFiles(root, 'HEAD')));
        for (const [index, files] of results.entries()) {
            expect(files).toEqual([
                { path: 'café\t\n.txt', originalPath: 'old', status: 'renamed', additions: 2, deletions: 1,
                    commitHash: 'HEAD', parentHash: index ? '4b825dc642cb6eb9a060e54bf8d69288fbee4904' : 'parent-one', repositoryRoot: roots[index] },
                { path: 'bin', status: 'modified', commitHash: 'HEAD',
                    parentHash: index ? '4b825dc642cb6eb9a060e54bf8d69288fbee4904' : 'parent-one', repositoryRoot: roots[index] },
            ]);
            const calls = vi.mocked(execFileAsync).mock.calls.filter(call => call[1]?.includes(index ? 'Debian' : 'Ubuntu'));
            expect(calls).toHaveLength(3);
            calls.forEach(call => expect(call[1]).toContain(`/home/${index ? 'two' : 'one'}/repo`));
            expect(calls.find(call => call[1]?.includes('--format=%P'))?.[1]).toEqual(expect.arrayContaining(['--end-of-options', 'HEAD', '--']));
        }
        vi.mocked(execFileAsync).mockImplementation(async (_exec, args) => {
            if (args?.includes('--format=%P')) throw { stderr: 'parent transport failed' };
            return { stdout: args?.includes('--name-status') ? 'A\0a\0' : '1\t0\ta\0', stderr: '' };
        });
        expect(await service.getCommitFiles(roots[0], 'HEAD')).toEqual([]);
    });

    it('does not report partial metadata after a numstat transport failure', async () => {
        vi.mocked(execFileAsync).mockImplementation(async (_exec, args) => {
            if (args?.includes('--numstat')) throw { stderr: 'numstat failed' };
            return { stdout: 'A\0a\0', stderr: '' };
        });
        await expect(loadCommitFiles('\\\\wsl$\\Ubuntu\\home\\repo', 'HEAD')).rejects.toThrow('numstat failed');
    });

    it('propagates transport errors' , async () => {
        vi.mocked(execFileAsync).mockRejectedValue({ stderr: 'WSL failed' });
        await expect(createCommitDiffProvider('\\\\wsl$\\Ubuntu\\home\\repo', 'HEAD').listFiles()).rejects.toThrow('WSL failed');
    });

    it('uses native scoped continuations and fingerprints fresh WSL bytes before truncation', async () => {
        vi.mocked(execFileAsync).mockClear();
        let current = raw;
        vi.mocked(execFileAsync).mockImplementation(async () => ({ stdout: current, stderr: '' }));
        const root = '\\\\wsl$\\Ubuntu\\repo\\transport-store';
        const provider = createCommitDiffProvider(root, 'HEAD');
        const stateless = vi.spyOn(loadNativeGit(), 'processGitPatch');
        try {
            expect((await provider.getFullDiff()).raw).toBe(raw.slice(0, -1));
            expect((await provider.getFileDiff('café.txt', { maxLines: 1 })).truncated).toBe(true);
            expect((await provider.getFullDiff()).raw).toBe(raw.slice(0, -1));
            current = raw.replace('+new', '+moved');
            expect((await provider.getFullDiff()).raw).toContain('+moved');
            expect(stateless).not.toHaveBeenCalled();
            expect(vi.mocked(execFileAsync)).toHaveBeenCalledTimes(4);
            vi.mocked(execFileAsync).mockRejectedValueOnce({ stderr: 'failed read' });
            await expect(provider.getFullDiff()).rejects.toThrow('failed read');
            expect((await provider.getFullDiff()).raw).toContain('+moved');
        } finally {
            stateless.mockRestore();
        }
    });

    it('rejects a delayed transport completion after its native scope refreshes', async () => {
        const addon = loadNativeGit();
        const store = addon.openGitPatchStore('delayed', '/repo/delayed', 'Ubuntu');
        const open = vi.spyOn(addon, 'openGitPatchStore').mockReturnValue(store);
        let release!: (output: { stdout: string; stderr: string }) => void;
        vi.mocked(execFileAsync).mockImplementationOnce(() => new Promise(resolve => { release = resolve; }));
        const provider = createCommitDiffProvider('\\\\wsl$\\Ubuntu\\repo\\delayed', 'HEAD');
        try {
            const pending = provider.getFullDiff();
            await vi.waitFor(() => expect(release).toBeTypeOf('function'));
            store.refresh();
            release({ stdout: raw, stderr: '' });
            await expect(pending).rejects.toThrow('patch store: Stale');
            vi.mocked(execFileAsync).mockResolvedValue({ stdout: raw.replace('+new', '+current'), stderr: '' });
            expect((await provider.getFullDiff()).raw).toContain('+current');
        } finally {
            open.mockRestore();
        }
    });

    it('reports stale native transport capabilities before executing WSL', async () => {
        const addon = loadNativeGit();
        const store = addon.openGitPatchStore('stale', '/repo/stale', 'Ubuntu');
        Object.defineProperty(store, 'beginTransport', { value: undefined });
        const open = vi.spyOn(addon, 'openGitPatchStore').mockReturnValue(store);
        vi.mocked(execFileAsync).mockClear();
        try {
            const provider = createCommitDiffProvider('\\\\wsl$\\Ubuntu\\repo\\stale', 'HEAD');
            await expect(provider.getFullDiff()).rejects.toBeInstanceOf(NativeAddonLoadError);
            await expect(provider.getFullDiff()).rejects.toThrow('build:native');
            expect(execFileAsync).not.toHaveBeenCalled();
        } finally {
            open.mockRestore();
            store.dispose();
        }
    });
});


it('routes working-tree batches by distro/root with Rust composition', async () => {
    vi.mocked(execFileAsync).mockClear();
    vi.mocked(execFileAsync).mockImplementation(async (_exec, args) => ({
        stdout: raw.replace('+new', args?.includes('Debian') ? '+two' : '+one'), stderr: '',
    }));
    const roots = ['\\\\wsl$\\Ubuntu\\home\\one\\repo', '\\\\wsl$\\Debian\\home\\two\\repo'];
    const results = await Promise.all(roots.map(root => createWorkingTreeDiffProvider(root).getFullDiff()));
    expect(results[0].raw).toContain('+one');
    expect(results[0].raw).not.toContain('+two');
    expect(results[1].raw).toContain('+two');
    for (const [index, distro] of ['Ubuntu', 'Debian'].entries()) {
        const calls = vi.mocked(execFileAsync).mock.calls.filter(call => call[1]?.includes(distro) && call[1]?.includes('diff'));
        expect(calls).toHaveLength(2);
        calls.forEach(call => expect(call[1]).toEqual(expect.arrayContaining([`/home/${index === 0 ? 'one' : 'two'}/repo`, '--literal-pathspecs', 'diff'])));
        expect(calls.filter(call => call[1]?.includes('--cached'))).toHaveLength(1);
    }
});

it.each(['refresh', 'dispose'] as const)('revokes delayed working-tree batches after %s', async action => {
    const addon = loadNativeGit();
    const store = addon.openGitPatchStore(`working-${action}`, `/repo/working-${action}`, 'Ubuntu');
    const open = vi.spyOn(addon, 'openGitPatchStore').mockReturnValue(store);
    const stateless = vi.spyOn(addon, 'composeGitWorkingTreePatch');
    const releases: Array<(value: { stdout: string; stderr: string }) => void> = [];
    vi.mocked(execFileAsync).mockImplementation(() => new Promise(resolve => releases.push(resolve)));
    try {
        const provider = createWorkingTreeDiffProvider(`\\\\wsl$\\Ubuntu\\repo\\working-${action}`);
        const pending = provider.getFullDiff();
        await vi.waitFor(() => expect(releases).toHaveLength(2));
        store[action]();
        releases.forEach(release => release({ stdout: raw, stderr: '' }));
        await expect(pending).rejects.toThrow(`patch store: ${action === 'refresh' ? 'Stale' : 'Closed'}`);
        expect(stateless).not.toHaveBeenCalled();
        if (action === 'refresh') {
            vi.mocked(execFileAsync).mockResolvedValue({ stdout: raw.replace('+new', '+fresh'), stderr: '' });
            expect((await provider.getFullDiff()).raw).toContain('+fresh');
        }
    } finally {
        open.mockRestore();
        stateless.mockRestore();
        store.dispose();
    }
});

it('retires failed working-tree continuations and reports stale composition before transport', async () => {
    const addon = loadNativeGit();
    const store = addon.openGitPatchStore('working-failed', '/repo/working-failed', 'Ubuntu');
    const open = vi.spyOn(addon, 'openGitPatchStore').mockReturnValue(store);
    const begin = vi.spyOn(store, 'beginTransport');
    try {
        const provider = createWorkingTreeDiffProvider('\\\\wsl$\\Ubuntu\\repo\\working-failed');
        vi.mocked(execFileAsync).mockRejectedValue({ stderr: 'batch failed' });
        await expect(provider.getFullDiff()).rejects.toThrow('batch failed');
        const ticket = begin.mock.results[0].value;
        expect(() => ticket.processWorkingTree([raw])).toThrow('Closed');
        vi.mocked(execFileAsync).mockResolvedValue({ stdout: raw, stderr: '' });
        expect((await provider.getFullDiff()).raw).toContain('+new');
        begin.mockImplementation(() => {
            const request = Object.getPrototypeOf(store).beginTransport.call(store);
            Object.defineProperty(request, 'processWorkingTree', { value: undefined });
            return request;
        });
        vi.mocked(execFileAsync).mockClear();
        await expect(provider.getFullDiff()).rejects.toBeInstanceOf(NativeAddonLoadError);
        expect(execFileAsync).not.toHaveBeenCalled();
    } finally {
        begin.mockRestore();
        open.mockRestore();
        store.dispose();
    }
});

it('routes production per-file working-tree patches through WSL with native context planning', async () => {
    vi.mocked(execFileAsync).mockClear();
    vi.mocked(execFileAsync).mockResolvedValue({ stdout: raw, stderr: '' });
    const root = '\\\\wsl$\\Ubuntu\\home\\repo';
    const service = new WorkingTreeService();
    for (const staged of [true, false]) {
        expect(await service.getFileDiff(root, 'café.txt', staged)).toBe(raw.slice(0, -1));
        const args = vi.mocked(execFileAsync).mock.calls.at(-1)?.[1];
        expect(args).toEqual(expect.arrayContaining(['Ubuntu', '/home/repo', '--literal-pathspecs', '-U99999', '--', 'café.txt']));
        expect(args?.includes('--cached')).toBe(staged);
    }
});

it('GitLogService pending/staged patches route WSL batches and compose headings in Rust', async () => {
    vi.mocked(execFileAsync).mockClear();
    vi.mocked(execFileAsync).mockImplementation(async (_exec, args) => ({
        stdout: raw.replace('+new', `+${args?.includes('Debian') ? 'two' : 'one'}-${args?.includes('--cached') ? 'stage' : 'disk'}`), stderr: '',
    }));
    const roots = ['\\\\wsl$\\Ubuntu\\home\\one\\repo', '\\\\wsl$\\Debian\\home\\two\\repo'];
    const service = new GitLogService();
    const results = await Promise.all(roots.map(root => service.getPendingChangesDiff(root)));
    for (const [index, marker] of ['one', 'two'].entries()) {
        expect(results[index]).toBe(`# Staged Changes\n\n${raw.replace('+new', `+${marker}-stage`).slice(0, -1)}\n\n# Unstaged Changes\n\n${raw.replace('+new', `+${marker}-disk`).slice(0, -1)}`);
        const calls = vi.mocked(execFileAsync).mock.calls.filter(call => call[1]?.includes(index ? 'Debian' : 'Ubuntu'));
        expect(calls).toHaveLength(2);
        calls.forEach(call => expect(call[1]).toContain(`/home/${marker}/repo`));
    }
    expect(await service.getStagedChangesDiff(roots[0])).toBe(raw.replace('+new', '+one-stage').slice(0, -1));
    for (const staged of [true, false]) {
        vi.mocked(execFileAsync).mockImplementation(async (_exec, args) => {
            if (args?.includes('--cached') === staged) throw { stderr: 'batch failed' };
            return { stdout: raw, stderr: '' };
        });
        expect(await service.getPendingChangesDiff(roots[0])).toBe('');
    }
    expect(await service.getStagedChangesDiff(roots[0])).toBe(raw.slice(0, -1));
    vi.mocked(execFileAsync).mockRejectedValue({ stderr: 'staged failed' });
    expect(await service.getStagedChangesDiff(roots[0])).toBe('');
});

it.each([false, true])('routes direct PR comparison plans through WSL and processes exact bytes in Rust (reversed planning: %s)', async reversedPlanning => {
    vi.mocked(execFileAsync).mockClear();
    vi.mocked(execFileAsync).mockImplementation(async (_exec, args) => ({
        stdout: raw.replace('+new', args?.includes('Debian') ? '+two' : '+one'), stderr: '',
    }));
    const roots = ['\\\\wsl$\\Ubuntu\\home\\one\\repo', '\\\\wsl$\\Debian\\home\\two\\repo'];
    const load = (root: string) => loadComparisonPatch(root, 'base', 'head', '[ab].txt', { contextLines: 99999 });
    const results = reversedPlanning ? await loadWithReversedPlanning(roots, load) : await Promise.all(roots.map(load));
    for (const [index, marker] of ['one', 'two'].entries()) {
        expect(results[index].content.raw).toBe(raw.replace('+new', `+${marker}`).slice(0, -1));
        const calls = vi.mocked(execFileAsync).mock.calls.filter(call => call[1]?.includes(index ? 'Debian' : 'Ubuntu'));
        expect(calls).toHaveLength(1);
        const args = calls[0][1];
        expect(args).toEqual(expect.arrayContaining([index ? 'Debian' : 'Ubuntu', `/home/${marker}/repo`, '--literal-pathspecs', 'diff', '-U99999', '--end-of-options', 'base', 'head', '--', '[ab].txt']));
        expect(args).not.toContain('base...head');
        expect(results[index].summary).toEqual({ filesChanged: 1, additions: 1, deletions: 1 });
    }
    vi.mocked(execFileAsync).mockRejectedValue({ stderr: 'comparison failed' });
    await expect(loadComparisonPatch(roots[0], 'base', 'head')).rejects.toThrow('comparison failed');
});

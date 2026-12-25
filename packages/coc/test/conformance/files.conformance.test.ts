import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { Code } from '@connectrpc/connect';
import { FileService, FileView, PreviewKind, RootKind } from '@plusplusoneplusplus/coc-api';
import { expectCode, itUnlessGap, uniqueLabel } from './helpers';
import { conformanceTargets, type ConformanceTarget } from './targets';

describe.each(conformanceTargets())('FileService notes roots ($name)', (factory) => {
    let t: ConformanceTarget;
    beforeAll(async () => { t = await factory.start(); });
    afterAll(async () => { await t?.close(); });

    const onServer = itUnlessGap(factory, 'files');
    const withRepo = itUnlessGap(factory, 'files', 'realGit');

    onServer('answers NOT_FOUND for a repo it does not know', async () => {
        await expectCode(t.client(FileService).listRoots({ kind: RootKind.NOTES, id: uniqueLabel('no-such-repo') }), Code.NotFound);
    });

    onServer('names only notes roots', async () => {
        await expectCode(t.client(FileService).listRoots({ kind: RootKind.REPO, id: 'any' }), Code.InvalidArgument);
    });

    onServer('refuses to delete the default root', async () => {
        await expectCode(t.client(FileService).deleteRoot({ root: { kind: RootKind.NOTES, id: 'any', name: '' } }), Code.InvalidArgument);
    });

    withRepo('adds, lists and removes a repo folder as a notes root', async () => {
        const folder = fs.mkdtempSync(path.join(os.tmpdir(), 'conformance-roots-'));
        const repo = await t.addRepo!(folder, uniqueLabel('conformance-roots'));
        try {
            const files = t.client(FileService);
            const before = await files.listRoots({ kind: RootKind.NOTES, id: repo.id });
            expect(before.roots.map(r => [r.root?.name, r.isDefault])).toEqual([['', true]]);
            expect(before.maxAdditional).toBeGreaterThan(0);

            const { root } = await files.createRoot({ kind: RootKind.NOTES, id: repo.id, path: 'docs/notes' });
            expect(root?.root?.name).toBe('docs/notes');
            await expectCode(files.createRoot({ kind: RootKind.NOTES, id: repo.id, path: 'docs/notes' }), Code.AlreadyExists);
            await expectCode(files.createRoot({ kind: RootKind.NOTES, id: repo.id, path: '../outside' }), Code.InvalidArgument);
            expect((await files.listRoots({ kind: RootKind.NOTES, id: repo.id })).roots.map(r => r.root?.name)).toEqual(['', 'docs/notes']);

            await files.deleteRoot({ root: { kind: RootKind.NOTES, id: repo.id, name: 'docs/notes' } });
            await expectCode(files.deleteRoot({ root: { kind: RootKind.NOTES, id: repo.id, name: 'docs/notes' } }), Code.NotFound);
        } finally {
            await repo.remove();
            fs.rmSync(folder, { recursive: true, force: true });
        }
    });
});

describe.each(conformanceTargets())('FileService previews ($name)', (factory) => {
    let t: ConformanceTarget;
    beforeAll(async () => { t = await factory.start(); });
    afterAll(async () => { await t?.close(); });

    const onServer = itUnlessGap(factory, 'files');
    const withRepo = itUnlessGap(factory, 'files', 'realGit');

    onServer('answers NOT_FOUND for a repo it does not know', async () => {
        await expectCode(t.client(FileService).getFile({ root: { kind: RootKind.REPO, id: uniqueLabel('no-such-repo') }, path: 'a.md', view: FileView.PREVIEW }), Code.NotFound);
        await expectCode(t.client(FileService).getFile({ root: { kind: RootKind.REPO, id: uniqueLabel('no-such-repo') }, path: 'a.md', view: FileView.STAT }), Code.NotFound);
    });

    withRepo('previews files and folders and refuses paths outside the repo', async () => {
        // Not under the temp dir: previews may read the temp dir anywhere.
        const scratch = path.resolve('.test-scratch');
        fs.mkdirSync(scratch, { recursive: true });
        const folder = fs.mkdtempSync(path.join(scratch, 'conformance-preview-'));
        fs.mkdirSync(path.join(folder, 'docs'));
        fs.writeFileSync(path.join(folder, 'docs', 'a.md'), '# A\nline 2\n');
        const outside = `${folder}-outside.md`;
        fs.writeFileSync(outside, 'private');
        const repo = await t.addRepo!(folder, uniqueLabel('conformance-preview'));
        try {
            const files = t.client(FileService);
            const file = (await files.getFile({ root: { kind: RootKind.REPO, id: repo.id }, path: 'docs/a.md', view: FileView.PREVIEW, lines: 0 })).preview!;
            expect(file.kind).toBe(PreviewKind.FILE);
            expect(file.path.endsWith('docs/a.md') || file.path.endsWith('docs\\a.md')).toBe(true);
            expect(file.lines).toEqual(['# A', 'line 2']);
            expect(file.totalLines).toBe(2);
            expect(file.content).toBe('# A\nline 2\n');

            const dir = (await files.getFile({ root: { kind: RootKind.REPO, id: repo.id }, path: 'docs', view: FileView.PREVIEW })).preview!;
            expect(dir.kind).toBe(PreviewKind.DIRECTORY);
            expect(dir.entries.map(e => [e.name, e.isDir])).toEqual([['a.md', false]]);

            expect((await files.getFile({ root: { kind: RootKind.REPO, id: repo.id }, path: 'docs', view: FileView.STAT })).preview?.kind).toBe(PreviewKind.DIRECTORY);
            await expectCode(files.getFile({ root: { kind: RootKind.REPO, id: repo.id }, path: 'docs/missing.md', view: FileView.PREVIEW }), Code.NotFound);
            await expectCode(files.getFile({ root: { kind: RootKind.REPO, id: repo.id }, path: `../${path.basename(outside)}`, view: FileView.PREVIEW }), Code.PermissionDenied);
            await expectCode(files.getFile({ root: { kind: RootKind.REPO, id: repo.id }, path: 'docs/a.md', view: FileView.HTML }), Code.InvalidArgument);
        } finally {
            await repo.remove();
            fs.rmSync(folder, { recursive: true, force: true });
            fs.rmSync(outside, { force: true });
        }
    });
});

describe.each(conformanceTargets())('FileService server root and repo actions ($name)', (factory) => {
    let t: ConformanceTarget;
    beforeAll(async () => { t = await factory.start(); });
    afterAll(async () => { await t?.close(); });

    const onServer = itUnlessGap(factory, 'files');
    const server = { kind: RootKind.SERVER, id: '', name: '' };
    const repoRoot = (id: string) => ({ kind: RootKind.REPO, id, name: '' });

    onServer('lists the home folder of the server root as folders only', async () => {
        const res = await t.client(FileService).listFiles({ root: server, path: '' });
        expect(res.rootPath).not.toBe('');
        expect(res.files.every(f => f.isDir)).toBe(true);
    });

    onServer('answers NOT_FOUND for a server folder that does not exist', async () => {
        await expectCode(t.client(FileService).listFiles({ root: server, path: path.join(os.tmpdir(), uniqueLabel('no-such-folder')) }), Code.NotFound);
    });

    onServer('reads server files only under trusted folders', async () => {
        const files = t.client(FileService);
        await expectCode(files.getFile({ root: server, path: '' }), Code.InvalidArgument);
        await expectCode(files.getFile({ root: server, path: path.join(os.homedir(), uniqueLabel('untrusted'), 'secret.txt') }), Code.PermissionDenied);
    });

    onServer('keeps the server root read-only', async () => {
        await expectCode(t.client(FileService).deleteFile({ root: server, path: path.join(os.tmpdir(), uniqueLabel('w')) }), Code.InvalidArgument);
    });

    onServer('replaces text and reveals files only in repo roots, checking the request before the repo', async () => {
        const files = t.client(FileService);
        const target = { line: 1, text: 'a', startColumn: 0, endColumn: 1 };
        await expectCode(files.replaceText({ root: server, query: 'a', files: [{ path: 'a.txt', targets: [target] }] }), Code.InvalidArgument);
        await expectCode(files.replaceText({ root: repoRoot(uniqueLabel('no-such-repo')), query: '', files: [] }), Code.InvalidArgument);
        await expectCode(files.replaceText({ root: repoRoot(uniqueLabel('no-such-repo')), query: 'a', files: [{ path: 'a.txt', targets: [target] }] }), Code.NotFound);
        await expectCode(files.revealFile({ root: server, path: 'a.txt' }), Code.InvalidArgument);
        await expectCode(files.revealFile({ root: repoRoot(uniqueLabel('no-such-repo')), path: '' }), Code.InvalidArgument);
        await expectCode(files.revealFile({ root: repoRoot(uniqueLabel('no-such-repo')), path: 'a.txt' }), Code.NotFound);
        await expectCode(files.getFile({ root: { kind: RootKind.REPO, id: uniqueLabel('no-such-repo') }, path: 'a.txt', view: FileView.IDENTITY }), Code.NotFound);
    });
});

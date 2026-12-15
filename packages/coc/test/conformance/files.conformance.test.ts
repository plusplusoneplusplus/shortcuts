import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { Code } from '@connectrpc/connect';
import { FileService, RootKind } from '@plusplusoneplusplus/coc-api';
import { expectCode, itUnlessGap, uniqueLabel } from './helpers';
import { conformanceTargets, type ConformanceTarget } from './targets';

describe.each(conformanceTargets())('FileService notes roots ($name)', (factory) => {
    let t: ConformanceTarget;
    beforeAll(async () => { t = await factory.start(); });
    afterAll(async () => { await t?.close(); });

    const withRepo = itUnlessGap(factory, 'realGit');

    it('answers NOT_FOUND for a repo it does not know', async () => {
        await expectCode(t.client(FileService).listRoots({ kind: RootKind.NOTES, id: uniqueLabel('no-such-repo') }), Code.NotFound);
    });

    it('names only notes roots', async () => {
        await expectCode(t.client(FileService).listRoots({ kind: RootKind.REPO, id: 'any' }), Code.InvalidArgument);
    });

    it('refuses to delete the default root', async () => {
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

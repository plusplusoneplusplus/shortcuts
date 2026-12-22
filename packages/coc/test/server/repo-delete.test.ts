import * as fs from 'fs';
import * as path from 'path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { Code } from '@connectrpc/connect';
import { RootKind } from '@plusplusoneplusplus/coc-api';
import { RepoTreeService } from '../../src/server/repos/tree-service';
import { fileRpcClient } from './helpers/file-rpc';

let fixture: string;
let roots: string[];
let service: RepoTreeService;

beforeEach(async () => {
    fixture = fs.mkdtempSync(path.resolve('.repo-delete-server-'));
    roots = ['one', 'two', 'group'].map(name => path.join(fixture, name));
    for (const root of roots) {
        fs.mkdirSync(root);
        fs.writeFileSync(path.join(root, 'same.txt'), 'keep');
    }
    fs.writeFileSync(path.join(fixture, 'workspaces.json'), JSON.stringify(roots.map((rootPath, i) =>
        ({ id: `repo-${i}`, rootPath, virtual: i === 2 }))));
    service = new RepoTreeService(fixture);
});
afterEach(async () => {
    service.dispose();
    fs.rmSync(fixture, { recursive: true, force: true });
});

/** FileService DeleteFile on a repo root: the Connect code it failed with, or 'ok'. */
const remove = (id = 'repo-0', target = 'same.txt') =>
    fileRpcClient({ tree: service })
        .deleteFile({ root: { kind: RootKind.REPO, id }, path: target })
        .then(() => 'ok' as const, (err: { code: Code; rawMessage: string }) => ({ code: err.code, message: err.rawMessage }));

describe('owning-server Explorer deletion', () => {
    it('deletes only the selected physical workspace and refreshes search', async () => {
        await service.listFilesRecursive('repo-0', '.');
        expect(await remove()).toBe('ok');
        expect((await service.listFilesRecursive('repo-0', '.')).files).toEqual([]);
        expect((await service.searchFiles('repo-0', 'same')).results).toEqual([]);
        expect(fs.readFileSync(path.join(roots[1], 'same.txt'), 'utf8')).toBe('keep');
        expect(await remove('repo-1')).toBe('ok');
    });

    it.each(['unknown', 'repo-2'])('rejects unresolved or virtual workspace %s without deletion', async id => {
        expect(await remove(id)).toMatchObject({ code: Code.NotFound });
        await expect(service.deleteEntry(id, 'same.txt')).rejects.toThrow('Repo not found');
        expect(fs.existsSync(path.join(roots[2], 'same.txt'))).toBe(true);
    });

    it('uses a re-registered live root instead of a previously warmed handle', async () => {
        await service.listFilesRecursive('repo-0', '.');
        fs.writeFileSync(path.join(fixture, 'workspaces.json'), JSON.stringify([
            { id: 'repo-0', rootPath: roots[1] },
        ]));
        expect(await remove()).toBe('ok');
        expect(fs.readFileSync(path.join(roots[0], 'same.txt'), 'utf8')).toBe('keep');
        expect(fs.existsSync(path.join(roots[1], 'same.txt'))).toBe(false);
    });

    it('refuses a workspace made virtual after its handle was warmed', async () => {
        await service.listFilesRecursive('repo-0', '.');
        fs.writeFileSync(path.join(fixture, 'workspaces.json'), JSON.stringify([
            { id: 'repo-0', rootPath: roots[0], virtual: true },
        ]));
        expect(await remove()).toMatchObject({ code: Code.NotFound });
        await expect(service.deleteEntry('repo-0', 'same.txt')).rejects.toThrow('Repo not found');
        expect(fs.readFileSync(path.join(roots[0], 'same.txt'), 'utf8')).toBe('keep');
    });

    it.each(['.', '/', '../same.txt', '.git', 'folder/.git'])('rejects invalid/protected %s', async target => {
        expect(await remove('repo-0', target)).toMatchObject({ code: Code.InvalidArgument });
        expect(fs.existsSync(path.join(roots[0], 'same.txt'))).toBe(true);
    });

    it('returns missing-target and missing-parameter errors explicitly', async () => {
        expect(await remove('repo-0', 'missing')).toMatchObject({ code: Code.NotFound });
        expect(await remove('repo-0', '')).toMatchObject({ code: Code.InvalidArgument });
    });

    it.each([
        ['ENTRY_CHANGED', Code.Aborted, 0],
        ['DELETE_IO_ERROR', Code.Internal, 0],
        ['DELETE_IO_ERROR', Code.Internal, 2],
    ])('projects %s as Connect code %i (removal count %i) without claiming rollback', async (code, connectCode, removedEntries) => {
        vi.spyOn(service, 'deleteEntry').mockRejectedValue(Object.assign(new Error('Deletion failed; no rollback'), { code, removedEntries }));
        expect(await remove()).toEqual({ code: connectCode, message: 'Deletion failed; no rollback' });
        expect(fs.existsSync(path.join(roots[0], 'same.txt'))).toBe(true);
    });

    it('surfaces an unavailable root instead of claiming success', async () => {
        fs.renameSync(roots[0], path.join(fixture, 'offline'));
        expect(await remove()).toMatchObject({ code: Code.Internal });
    });
});

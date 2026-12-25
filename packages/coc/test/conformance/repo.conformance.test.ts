/**
 * ProjectService repo registration: CreateRepo / ListRepos / UpdateRepo /
 * DeleteRepo, plus ListRepos discover_path / badges and ReportActiveRepo.
 * Every check makes its own temp folder and forgets it again, so it also
 * runs against a shared server.
 */
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { Code } from '@connectrpc/connect';
import { ProjectService } from '@plusplusoneplusplus/coc-api';
import { safeRm } from '../helpers/safe-rm';
import { conformanceTargets, type ConformanceTarget } from './targets';
import { expectCode, uniqueLabel } from './helpers';

describe.each(conformanceTargets())('ProjectService repos ($name)', (factory) => {
    let t: ConformanceTarget;
    let dir: string;
    beforeAll(async () => {
        t = await factory.start();
        dir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'coc-conformance-repo-')));
    });
    afterAll(async () => {
        await t?.close();
        if (dir) {await safeRm(dir);}
    });

    const client = () => t.client(ProjectService);

    it('creates a repo for a folder, lists it, answers it again for the same folder, and deletes it', async () => {
        const name = uniqueLabel('conformance-repo');
        const { repo } = await client().createRepo({ rootPath: dir, name });
        expect(repo?.id).toBeTruthy();
        expect(repo?.name).toBe(name);
        expect(repo?.rootPath).toBe(dir);
        try {
            expect((await client().listRepos({})).repos.map(r => r.id)).toContain(repo!.id);
            expect((await client().createRepo({ rootPath: dir, name })).repo?.id).toBe(repo!.id);
        } finally {
            await client().deleteRepo({ id: repo!.id });
        }
        expect((await client().listRepos({})).repos.map(r => r.id)).not.toContain(repo!.id);
        await expectCode(client().deleteRepo({ id: repo!.id }), Code.NotFound);
    });

    it('names the repo after its folder when no name is given', async () => {
        const { repo } = await client().createRepo({ rootPath: dir });
        try {
            expect(repo?.name).toBe(path.basename(dir));
        } finally {
            await client().deleteRepo({ id: repo!.id });
        }
    });

    it('answers invalid_argument for a blank or relative root_path', async () => {
        await expectCode(client().createRepo({ rootPath: '  ' }), Code.InvalidArgument);
        await expectCode(client().createRepo({ rootPath: 'relative/folder' }), Code.InvalidArgument);
    });

    it('answers invalid_argument for an empty id and not_found for an unknown one', async () => {
        await expectCode(client().deleteRepo({ id: '' }), Code.InvalidArgument);
        await expectCode(client().deleteRepo({ id: 'no-such-repo' }), Code.NotFound);
    });
    it('keeps an explicit id and answers full rows from ListRepos all', async () => {
        const gitDir = path.join(dir, 'explicit-git');
        fs.mkdirSync(path.join(gitDir, '.git'), { recursive: true });
        const id = uniqueLabel('conformance-repo-id');
        const { repo } = await client().createRepo({ id, rootPath: gitDir, name: 'explicit' });
        try {
            expect(repo?.id).toBe(id);
            const plain = (await client().listRepos({ ids: [id] })).repos[0];
            expect(plain?.rootPath).toBe(gitDir);
            const full = (await client().listRepos({ all: true, ids: [id] })).repos[0];
            expect(full?.id).toBe(id);
            expect(full?.isGitRepo).toBe(true);
            expect(full?.copyPath).toBe(gitDir);
        } finally {
            await client().deleteRepo({ id });
        }
    });

    it('updates the masked fields of a repo and leaves the rest', async () => {
        const { repo } = await client().createRepo({ rootPath: dir, name: uniqueLabel('conformance-update') });
        try {
            const renamed = uniqueLabel('conformance-renamed');
            const { repo: updated } = await client().updateRepo({
                repo: { id: repo!.id, name: renamed, description: 'about this repo', rootPath: '/ignored' },
                updateMask: { paths: ['name', 'description'] },
            });
            expect(updated?.name).toBe(renamed);
            expect(updated?.description).toBe('about this repo');
            expect(updated?.rootPath).toBe(dir);
            expect((await client().listRepos({ ids: [repo!.id] })).repos[0]?.name).toBe(renamed);
            await expectCode(client().updateRepo({ repo: { id: repo!.id }, updateMask: { paths: ['id'] } }), Code.InvalidArgument);
        } finally {
            await client().deleteRepo({ id: repo!.id });
        }
    });

    it('answers invalid_argument for UpdateRepo without an id and not_found for an unknown one', async () => {
        await expectCode(client().updateRepo({ repo: { name: 'x' }, updateMask: { paths: ['name'] } }), Code.InvalidArgument);
        await expectCode(client().updateRepo({ repo: { id: 'no-such-repo', name: 'x' }, updateMask: { paths: ['name'] } }), Code.NotFound);
    });

    it('answers invalid_argument for ListRepos discover_path with a blank or missing path', async () => {
        await expectCode(client().listRepos({ discoverPath: ' ' }), Code.InvalidArgument);
        await expectCode(client().listRepos({ discoverPath: 'relative/no-such-folder' }), Code.InvalidArgument);
    });

    it('lists only unregistered repos from ListRepos discover_path', async () => {
        const { repos } = await client().listRepos({ discoverPath: dir });
        const known = new Set((await client().listRepos({})).repos.map(r => r.rootPath));
        for (const found of repos) {
            expect(found.id).toBe('');
            expect(found.rootPath).toBeTruthy();
            expect(found.name).toBeTruthy();
            expect(known.has(found.rootPath)).toBe(false);
        }
    });

    it('fills list badges with ListRepos badges', async () => {
        const { repo } = await client().createRepo({ rootPath: dir, name: uniqueLabel('conformance-badges') });
        try {
            const { repos } = await client().listRepos({ ids: [repo!.id, 'no-such-repo'], badges: true });
            expect(repos.map(r => r.id)).toEqual([repo!.id]);
            expect(repos[0]).toMatchObject({ unreadCount: 0, ralphAwaitingInput: 0 });
        } finally {
            await client().deleteRepo({ id: repo!.id });
        }
    });

    // Only coc-server follows the open repos.
    it.skipIf(factory.name === 'node server')('tracks the active repo per client', async () => {
        const { repo } = await client().createRepo({ rootPath: dir, name: uniqueLabel('conformance-active') });
        const clientId = uniqueLabel('conformance-client');
        try {
            expect((await client().reportActiveRepo({ clientId, repoId: repo!.id })).activeRepoIds).toContain(repo!.id);
            expect((await client().reportActiveRepo({ clientId, repoId: '' })).activeRepoIds).not.toContain(repo!.id);
        } finally {
            await client().deleteRepo({ id: repo!.id });
        }
    });

    it('answers invalid_argument for ReportActiveRepo without a client and not_found for an unknown repo', async () => {
        await expectCode(client().reportActiveRepo({ clientId: ' ', repoId: '' }), Code.InvalidArgument);
        await expectCode(client().reportActiveRepo({ clientId: uniqueLabel('conformance-client'), repoId: 'no-such-repo' }), Code.NotFound);
    });
});
